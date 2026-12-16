// Feature #27: OSHA/EPA pre-job safety checklists. Rules live on the server (safety_api);
// a job cannot be clocked in until its safety log is on file.
export interface SafetyItem {
  key: string;
  label: string;
  required: boolean;
}

export interface SafetyChecklist {
  id: string;
  name: string;
  description?: string | null;
  regulation?: string | null;
  scope: 'all' | 'pesticide' | 'non_pesticide' | 'product';
  catalog_product_id?: string | null;
  items: SafetyItem[];
  requires_ppe_photo: boolean;
  version: number;
}

export interface SafetyProduct {
  id: string;
  code: string;
  trade_name: string;
  manufacturer?: string;
  category: 'pesticide' | 'non_pesticide';
  identifier_type?: string | null;
  identifier_value?: string | null;
}

export interface SafetyLog {
  id: string;
  job_id: string;
  submitted_at: string;
  has_ppe_photo: boolean;
  products: SafetyProduct[];
  checklists: SafetyChecklist[];
  notes?: string | null;
}

export interface SafetyRequirements {
  job_id: string;
  job_status: string;
  required: boolean;
  satisfied: boolean;
  latest_log: SafetyLog | null;
  products: SafetyProduct[];
  selected_products: SafetyProduct[];
  checklists: SafetyChecklist[];
  requires_ppe_photo: boolean;
}

export const safetyToken = () => sessionStorage.getItem('crm_access_token');
export class SafetyError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const base = ((import.meta as unknown as { env: Record<string, string> }).env.VITE_API_BASE_URL || '/api/v1').replace(/\/$/, '') + '/safety';

export async function safetyApi<T>(path: string, body?: unknown): Promise<T> {
  const token = safetyToken();
  if (!token) throw new SafetyError(401, 'Sign in through your organization to view safety checklists.');
  let response: Response;
  try {
    response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new SafetyError(0, 'Connection interrupted. Your safety log is not confirmed; retry when connected.');
  }
  let value: any;
  try {
    value = await response.json();
  } catch {
    throw new SafetyError(0, 'Response could not be confirmed. Retry the same action.');
  }
  if (!response.ok) throw new SafetyError(response.status, value?.error || value?.detail || 'Safety request failed.');
  return value as T;
}

export const MAX_PHOTO_CHARS = 2_000_000;

/** Reads a camera photo as a data URL, shrinking it when it is over the 2 MB limit. */
export async function photoDataUrl(file: File, shrink: (dataUrl: string) => Promise<string> = shrinkImage): Promise<string> {
  if (!file.type.startsWith('image/')) throw new SafetyError(400, 'Choose a photo (image file).');
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new SafetyError(400, 'The photo could not be read.'));
    reader.readAsDataURL(file);
  });
  if (dataUrl.length <= MAX_PHOTO_CHARS) return dataUrl;
  const smaller = await shrink(dataUrl);
  if (smaller.length > MAX_PHOTO_CHARS) throw new SafetyError(400, 'The photo is too large. Retake it at a lower resolution.');
  return smaller;
}

/* v8 ignore start -- needs a real canvas; jsdom has none. */
export function shrinkImage(dataUrl: string, maxSide = 1280): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) return reject(new SafetyError(400, 'The photo could not be resized.'));
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => reject(new SafetyError(400, 'The photo could not be read.'));
    img.src = dataUrl;
  });
}
/* v8 ignore stop */
