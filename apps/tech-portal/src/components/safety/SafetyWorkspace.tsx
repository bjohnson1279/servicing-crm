import { useEffect, useMemo, useState } from 'react';
import { photoDataUrl, safetyApi, safetyToken, SafetyError } from './safetyApi';
import type { SafetyLog, SafetyRequirements } from './safetyApi';

const scopeLabel: Record<string, string> = {
  all: 'Every job',
  pesticide: 'Pesticide use',
  non_pesticide: 'Non-pesticide products',
  product: 'Product-specific',
};

/**
 * Feature #27: the technician's pre-job safety checklist. The server decides which
 * checklists apply (from the catalog products declared here) and refuses clock-in
 * until a safety log, with a PPE photo where required, is on file.
 */
export default function SafetyWorkspace({ jobId, onSatisfied }: { jobId?: string; onSatisfied?: (log: SafetyLog) => void }) {
  const [token] = useState(safetyToken());
  const [req, setReq] = useState<SafetyRequirements>();
  const [productIds, setProductIds] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<string, Record<string, boolean>>>({});
  const [photo, setPhoto] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!token || !jobId) return;
    let active = true;
    setBusy(true);
    const q = productIds.length ? '?product_ids=' + encodeURIComponent(productIds.join(',')) : '';
    safetyApi<SafetyRequirements>(`/jobs/${encodeURIComponent(jobId)}/requirements${q}`)
      .then(r => {
        if (active) setReq(r);
      })
      .catch(e => {
        if (active) setNotice(e instanceof Error ? e.message : 'Safety request failed');
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [token, jobId, productIds.join(',')]);

  const missing = useMemo(() => {
    if (!req) return [];
    const out: string[] = [];
    for (const c of req.checklists) for (const i of c.items) if (i.required && !answers[c.id]?.[i.key]) out.push(`${c.name}: ${i.label}`);
    if (req.requires_ppe_photo && !photo) out.push('PPE photo');
    return out;
  }, [req, answers, photo]);

  if (!token) return <p role="status">Sign in through your organization to complete safety checklists.</p>;
  if (!jobId) return <p role="status">Open a job to complete its safety checklist.</p>;

  function toggleProduct(id: string) {
    setProductIds(ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]));
  }

  function answer(checklist: string, key: string, value: boolean) {
    setAnswers(a => ({ ...a, [checklist]: { ...a[checklist], [key]: value } }));
  }

  async function choosePhoto(file?: File) {
    if (!file) return;
    setNotice('');
    try {
      setPhoto(await photoDataUrl(file));
    } catch (e) {
      setPhoto('');
      setNotice(e instanceof Error ? e.message : 'The photo could not be read.');
    }
  }

  async function submit() {
    if (!req || missing.length) return;
    setBusy(true);
    setNotice('');
    try {
      const log = await safetyApi<SafetyLog>(`/jobs/${encodeURIComponent(jobId!)}/logs`, {
        product_ids: productIds,
        responses: answers,
        ppe_photo_data_url: photo || undefined,
        notes: notes.trim() || undefined,
      });
      setReq({ ...req, satisfied: true, latest_log: log });
      setNotice('Safety log recorded. You can clock in.');
      onSatisfied?.(log);
    } catch (e) {
      setNotice(e instanceof SafetyError ? e.message : 'Safety log was not recorded. Retry.');
    } finally {
      setBusy(false);
    }
  }

  if (!req) return <p role="status">{notice || (busy ? 'Loading safety requirements…' : '')}</p>;

  return (
    <section aria-labelledby="safety-heading" className="safety-workspace">
      <h3 id="safety-heading">Pre-job safety checklist</h3>
      {!req.required && <p role="status">Your company has no safety checklists yet. No safety log is needed to start.</p>}
      {req.required && req.satisfied && req.latest_log && (
        <p role="status">
          Safety log on file ({new Date(req.latest_log.submitted_at).toLocaleString()}
          {req.latest_log.has_ppe_photo ? ', PPE photo attached' : ''}). Submit again if your products change.
        </p>
      )}
      {req.required && !req.satisfied && <p role="alert">Required before you clock in.</p>}

      {req.required && (
        <>
          <fieldset>
            <legend>Products you will apply</legend>
            {req.products.length === 0 && <p>No verified catalog products are available. Only general checklists apply.</p>}
            {req.products.map(p => (
              <label key={p.id} style={{ display: 'block' }}>
                <input type="checkbox" checked={productIds.includes(p.id)} onChange={() => toggleProduct(p.id)} disabled={busy} />{' '}
                {p.trade_name} ({p.code}){p.category === 'pesticide' ? ' · pesticide' : ''}
                {p.identifier_value ? ` · ${p.identifier_type || 'ID'} ${p.identifier_value}` : ''}
              </label>
            ))}
          </fieldset>

          {req.checklists.map(c => (
            <fieldset key={c.id}>
              <legend>
                {c.name} <small>({scopeLabel[c.scope] || c.scope}{c.regulation ? ` · ${c.regulation}` : ''})</small>
              </legend>
              {c.description && <p>{c.description}</p>}
              {c.items.map(i => (
                <label key={i.key} style={{ display: 'block' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(answers[c.id]?.[i.key])}
                    onChange={e => answer(c.id, i.key, e.target.checked)}
                    disabled={busy}
                  />{' '}
                  {i.label}
                  {i.required ? ' *' : ' (optional)'}
                </label>
              ))}
            </fieldset>
          ))}

          {req.requires_ppe_photo && (
            <fieldset>
              <legend>PPE photo *</legend>
              <p>Take a photo showing the protective equipment you are wearing.</p>
              <input
                type="file"
                accept="image/*"
                capture="environment"
                aria-label="PPE photo"
                onChange={e => choosePhoto(e.target.files?.[0])}
                disabled={busy}
              />
              {photo && <img src={photo} alt="PPE photo preview" style={{ maxWidth: 160, display: 'block', marginTop: 8 }} />}
            </fieldset>
          )}

          <label style={{ display: 'block' }}>
            Notes (optional)
            <textarea value={notes} onChange={e => setNotes(e.target.value)} maxLength={2000} disabled={busy} />
          </label>

          {missing.length > 0 && <p>Still needed: {missing.join('; ')}</p>}
          <button type="button" onClick={submit} disabled={busy || missing.length > 0}>
            {busy ? 'Saving…' : req.satisfied ? 'Submit updated safety log' : 'Submit safety log'}
          </button>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
