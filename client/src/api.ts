import axios from 'axios';

const api = axios.create({
  baseURL: '/api',
});

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (res) => res,
  (err) => {
    const reqUrl = err.config?.url || '';
    if (err.response?.status === 401 && !reqUrl.includes('/auth/login')) {
      localStorage.removeItem('token');
      window.location.href = '/login';
    }
    return Promise.reject(err);
  }
);

export default api;

// Auth
export const login = (email: string, password: string) =>
  api.post('/auth/login', { email, password });
export const register = (data: any) => api.post('/auth/register', data);
export const getMe = () => api.get('/auth/me');

// Projects
export const getProjects = () => api.get('/projects');
export const createProject = (data: any) => api.post('/projects', data);
export const getProject = (id: string) => api.get(`/projects/${id}`);
export const updateProject = (id: string, data: any) => api.put(`/projects/${id}`, data);
export const deleteProject = (id: string) => api.delete(`/projects/${id}`);

// Documents
export const uploadDocument = (formData: FormData) =>
  api.post('/documents/upload', formData, { headers: { 'Content-Type': 'multipart/form-data' } });
export const getDocuments = (projectId?: string, inspectionId?: string) =>
  api.get('/documents', { params: { ...(projectId ? { projectId } : {}), ...(inspectionId ? { inspectionId } : {}) } });
export const getDocument = (id: string) => api.get(`/documents/${id}`);
export const processDocument = (id: string) => api.post(`/documents/${id}/process`);
export const deleteDocument = (id: string) => api.delete(`/documents/${id}`);

// Inspections
export const getInspections = (projectId?: string, inspectorId?: string) =>
  api.get('/inspections', { params: { ...(projectId ? { projectId } : {}), ...(inspectorId ? { inspectorId } : {}) } });
export const createInspection = (data: any) => api.post('/inspections', data);
export const getInspection = (id: string) => api.get(`/inspections/${id}`);
export const updateInspection = (id: string, data: any) => api.put(`/inspections/${id}`, data);
export const deleteInspection = (id: string) => api.delete(`/inspections/${id}`);
export const importRFI = (inspectionId: string, documentId: string) =>
  api.post(`/inspections/${inspectionId}/import-rfi`, { documentId });
export const importITP = (inspectionId: string, documentId: string) =>
  api.post(`/inspections/${inspectionId}/import-itp`, { documentId });
export const autofillSummary = (inspectionId: string) =>
  api.post(`/inspections/${inspectionId}/autofill-summary`);
export const aiSynthesizeInspection = (inspectionId: string, options?: { forceOverwriteSummary?: boolean }) =>
  api.post(`/inspections/${inspectionId}/ai-synthesize`, options || {});
export const recallRFI = (inspectionId: string, options?: { documentId?: string; clearFirst?: boolean }) =>
  api.post(`/inspections/${inspectionId}/recall-rfi`, options || {});
export const saveDailyChecklist = (inspectionId: string, entries: any[]) =>
  api.post(`/inspections/${inspectionId}/daily-checklist`, { entries });
export const parseOfferList = (inspectionId: string, data: FormData | { documentId?: string; offerText?: string; offerReference?: string }) => {
  if (data instanceof FormData) {
    return api.post(`/inspections/${inspectionId}/parse-offer-list`, data, { headers: { 'Content-Type': 'multipart/form-data' } });
  }
  return api.post(`/inspections/${inspectionId}/parse-offer-list`, data);
};
export const applyOfferList = (inspectionId: string, data: any) =>
  api.post(`/inspections/${inspectionId}/apply-offer-list`, data);

// Items
export const addItem = (data: any) => api.post('/inspections/items', data);
export const updateItem = (id: string, data: any) => api.put(`/inspections/items/${id}`, data);
export const deleteItem = (id: string) => api.delete(`/inspections/items/${id}`);
export const deleteItemsBatch = (itemIds: string[]) =>
  api.post('/inspections/items/delete-batch', { itemIds });

// Activities
export const addActivity = (data: any) => api.post('/inspections/activities', data);
export const updateActivity = (id: string, data: any) => api.put(`/inspections/activities/${id}`, data);
export const deleteActivity = (id: string) => api.delete(`/inspections/activities/${id}`);

// Results
export const addResult = (data: any) => api.post('/results', data);
export const updateResult = (id: string, data: any) => api.put(`/results/${id}`, data);
export const deleteResult = (id: string) => api.delete(`/results/${id}`);

// Photos
export const uploadPhoto = (formData: FormData) =>
  api.post('/photos/upload', formData, { headers: { 'Content-Type': 'multipart/form-data' } });
export const getPhotos = (inspectionId: string) =>
  api.get('/photos', { params: { inspectionId } });
export const deletePhoto = (id: string) => api.delete(`/photos/${id}`);
export const deletePhotosBatch = (photoIds: string[]) =>
  api.post('/photos/delete-batch', { photoIds });
export const updatePhotosBatch = (data: { photoIds: string[]; category?: string; itemId?: string }) =>
  api.post('/photos/update-batch', data);
export const updatePhoto = (id: string, data: { caption?: string; category?: string; itemId?: string | null }) =>
  api.put(`/photos/${id}`, data);
export const autoCaptionPhotos = (inspectionId: string, forceAll = false) =>
  api.post(`/photos/auto-caption/${inspectionId}`, { forceAll });

// Attendees
export const addAttendee = (data: any) => api.post('/inspections/attendees', data);
export const updateAttendee = (id: string, data: any) => api.put(`/inspections/attendees/${id}`, data);
export const deleteAttendee = (id: string) => api.delete(`/inspections/attendees/${id}`);

// Observations
export const addObservation = (data: any) => api.post('/inspections/observations', data);
export const updateObservation = (id: string, data: any) => api.put(`/inspections/observations/${id}`, data);
export const deleteObservation = (id: string) => api.delete(`/inspections/observations/${id}`);

// Instruments & Calibration (Section 5.0)
export const addInstrument = (data: any) => api.post('/instruments', data);
export const getInstruments = (inspectionId?: string, projectId?: string) =>
  api.get('/instruments', { params: { inspectionId, projectId } });
export const updateInstrument = (id: string, data: any) => api.put(`/instruments/${id}`, data);
export const deleteInstrument = (id: string) => api.delete(`/instruments/${id}`);
export const autoPopulateInstruments = (inspectionId: string) =>
  api.post(`/inspections/${inspectionId}/auto-instruments`);
export const addCalibrationCert = (data: any) => api.post('/instruments/calibration', data);

// Validation
export const validateInspection = (inspectionId: string) =>
  api.get(`/validation/${inspectionId}`);

// Reports
export const generateReport = (
  inspectionId: string,
  templateName?: string,
  format: 'docx' | 'pdf' = 'docx',
  options?: { preview?: boolean }
) =>
  api.post(`/reports/generate/${inspectionId}`, { templateName, format, ...(options?.preview ? { preview: true } : {}) }, { responseType: 'blob' });
export const markReportExported = (inspectionId: string) =>
  api.post(`/reports/mark-exported/${inspectionId}`);
export const getTemplates = (type?: 'IR' | 'FR' | 'TS') => api.get('/reports/templates', { params: type ? { type } : {} });
export const getTimesheet = (inspectionId: string) => api.get(`/inspections/${inspectionId}/timesheet`);
export const saveTimesheet = (inspectionId: string, data: any) => api.put(`/inspections/${inspectionId}/timesheet`, data);
export const autofillTimesheet = (inspectionId: string, includeDefaultDayRow = false) =>
  api.post(`/inspections/${inspectionId}/timesheet/autofill`, { includeDefaultDayRow });
export const generateTimesheet = (inspectionId: string, timesheetData?: any, templateName?: string, format: 'docx' | 'pdf' = 'docx') =>
  api.post(`/reports/generate-timesheet/${inspectionId}`, { timesheetData, templateName, format }, { responseType: 'blob' });
export const exportInspectionPackage = (inspectionId: string) =>
  api.get(`/reports/export-package/${inspectionId}`, { responseType: 'blob' });
export const uploadTemplate = (formData: FormData) =>
  api.post('/reports/templates/upload', formData, { headers: { 'Content-Type': 'multipart/form-data' } });
export const updateTemplateCategory = (name: string, type: 'IR' | 'FR') =>
  api.put(`/reports/templates/${encodeURIComponent(name)}/category`, { type });
export const renameTemplate = (name: string, displayName: string, newFileName?: string) =>
  api.put(`/reports/templates/${encodeURIComponent(name)}/rename`, { displayName, newFileName });
export const deleteTemplate = (name: string) => api.delete(`/reports/templates/${name}`);
export const runCleanup = () => api.post('/reports/cleanup');
export const uploadInspectionDocument = (inspectionId: string, formData: FormData) =>
  api.post(`/inspections/${inspectionId}/upload-doc`, formData, { headers: { 'Content-Type': 'multipart/form-data' } });
export const getReportLogs = (inspectionId?: string) =>
  api.get('/reports/logs', { params: inspectionId ? { inspectionId } : {} });
export const getTemplateStatus = (inspectionId: string, templateName?: string) =>
  api.get(`/reports/template-status/${inspectionId}`, { params: templateName ? { templateName } : {} });
export const useDocumentAsTemplate = (inspectionId: string, documentId: string) =>
  api.post(`/reports/use-document-as-template/${inspectionId}/${documentId}`);

// Test Evidence (Hydraulic, NDE, MTC)
export const extractEvidence = (inspectionId: string, formDataOrPayload: FormData | { documentId: string }) => {
  const isForm = formDataOrPayload instanceof FormData;
  return api.post(
    `/inspections/${inspectionId}/extract-evidence`,
    formDataOrPayload,
    isForm ? { headers: { 'Content-Type': 'multipart/form-data' } } : undefined
  );
};
export const applyEvidence = (inspectionId: string, data: any) =>
  api.post(`/inspections/${inspectionId}/apply-evidence`, data);

// Admin & Releases
export const getReleases = () => api.get('/admin/releases');
export const addReleaseNote = (data: any) => api.post('/admin/releases', data);
export const getSystemStatus = () => api.get('/admin/system-status');
export const checkServerVersion = () => api.get('/admin/version');
export const sendHeartbeat = (data: any) => api.post('/admin/heartbeat', data);
export const getOnlineUsers = () => api.get('/admin/online-users');

// User & Hierarchy Management
export const getUsers = () => api.get('/users');
export const getManagers = () => api.get('/users/managers');
export const getUserTree = () => api.get('/users/tree');
export const createUser = (data: any) => api.post('/users', data);
export const updateUser = (id: string, data: any) => api.put(`/users/${id}`, data);
export const deleteUser = (id: string) => api.delete(`/users/${id}`);

// Project Members / Staff Assignment
export const getProjectMembers = (projectId: string) => api.get(`/projects/${projectId}/members`);
export const addProjectMember = (projectId: string, userId: string) =>
  api.post(`/projects/${projectId}/members`, { userId });
export const removeProjectMember = (projectId: string, userId: string) =>
  api.delete(`/projects/${projectId}/members/${userId}`);

// Suggestions (Customer, Supplier, Location)
export const getSuggestions = () => api.get('/suggestions');
export const addSuggestion = (category: string, value: string) =>
  api.post('/suggestions', { category, value });

