import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, ExternalLink, RefreshCw, Save, ShieldCheck, Upload } from 'lucide-react';
import { supabase } from './supabase';
import './exchange.css';

type Category = {
  id: string;
  name: string;
  usdt_inr_rate: number;
  available_funds_inr: number;
  reserved_funds_inr: number;
  enabled: boolean;
  review_only: boolean;
};
type DepositSettings = {
  deposit_address: string | null;
  deposit_network: string;
  deposit_qr_path: string | null;
  payment_instructions: string;
  payout_instructions: string;
  allow_mqr: boolean;
  allow_bank_account: boolean;
};
type ExchangeRequest = {
  id: string;
  user_id: string;
  category_id: string;
  usdt_amount: number;
  inr_amount: number;
  rate_snapshot: number;
  payment_method_type: 'mqr' | 'bank_account';
  payment_method_snapshot: Record<string, string>;
  deposit_network: string | null;
  deposit_address_snapshot: string | null;
  proof_path: string | null;
  status: string;
  deposit_verification_status: string;
  payout_status: string;
  proof_submitted_at: string | null;
  created_at: string;
};
type History = { id: number; status_before: string | null; status_after: string; created_at: string };
type AdminNote = { id: number; note: string; created_at: string };
type Profile = { id: string; full_name: string | null };
type CategoryDraft = { rate: string; funds: string };

const nextStatuses: Record<string, string[]> = {
  proof_submitted: ['deposit_verification_pending', 'rejected'],
  deposit_verification_pending: ['deposit_verified', 'rejected'],
  deposit_verified: ['payout_processing', 'rejected'],
  payout_processing: ['payout_sent', 'rejected'],
};
const statusNames: Record<string, string> = {
  awaiting_deposit: 'Awaiting Deposit',
  proof_submitted: 'Proof Submitted',
  deposit_verification_pending: 'Deposit Verification Pending',
  deposit_verified: 'Deposit Verified',
  payout_processing: 'Payout Processing',
  payout_sent: 'Payout Sent',
  completed: 'Completed',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};
const rupees = (value: number) => `₹${value.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const rateRupees = (value: number) => `₹${value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
const usdt = (value: number) => `${value.toLocaleString('en-US', { maximumFractionDigits: 6 })} USDT`;

export default function ExchangeManagement({ userId }: { userId: string }) {
  const [categories, setCategories] = useState<Category[]>([]);
  const [categoryDrafts, setCategoryDrafts] = useState<Record<string, CategoryDraft>>({});
  const [settings, setSettings] = useState<DepositSettings | null>(null);
  const [adminQrUrl, setAdminQrUrl] = useState('');
  const [address, setAddress] = useState('');
  const [network, setNetwork] = useState('TRC20');
  const [paymentInstructions, setPaymentInstructions] = useState('');
  const [payoutInstructions, setPayoutInstructions] = useState('');
  const [allowMqr, setAllowMqr] = useState(true);
  const [allowBankAccount, setAllowBankAccount] = useState(true);
  const [qrFile, setQrFile] = useState<File | null>(null);
  const [removeQr, setRemoveQr] = useState(false);
  const [requests, setRequests] = useState<ExchangeRequest[]>([]);
  const [owners, setOwners] = useState<Record<string, string>>({});
  const [selectedId, setSelectedId] = useState('');
  const [proofUrl, setProofUrl] = useState('');
  const [mqrUrl, setMqrUrl] = useState('');
  const [history, setHistory] = useState<History[]>([]);
  const [notes, setNotes] = useState<AdminNote[]>([]);
  const [noteDraft, setNoteDraft] = useState('');
  const [statusNoteDraft, setStatusNoteDraft] = useState('');
  const [statusDraft, setStatusDraft] = useState('');
  const [statusConfirmed, setStatusConfirmed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const selectedRequest = requests.find((request) => request.id === selectedId);

  const loadRequests = useCallback(async () => {
    const { data, error: requestError } = await supabase.from('exchange_requests')
      .select('*').order('created_at', { ascending: false }).limit(200);
    if (requestError) {
      setError(requestError.message);
      return;
    }
    const rows = (data || []) as ExchangeRequest[];
    setRequests(rows);
    if (rows.length) setSelectedId((current) => current || rows[0].id);
    const ownerIds = [...new Set(rows.map((request) => request.user_id))];
    if (ownerIds.length) {
      const { data: profiles, error: profileError } = await supabase.from('profiles')
        .select('id,full_name').in('id', ownerIds);
      if (profileError) setError(profileError.message);
      else setOwners(Object.fromEntries(((profiles || []) as Profile[]).map((profile) => [
        profile.id, profile.full_name?.trim() || 'Unnamed user',
      ])));
    }
  }, []);

  const loadConfig = useCallback(async () => {
    const [categoryResult, settingsResult] = await Promise.all([
      supabase.from('exchange_categories').select('*').order('id'),
      supabase.from('exchange_deposit_settings')
        .select('deposit_address,deposit_network,deposit_qr_path,payment_instructions,payout_instructions,allow_mqr,allow_bank_account')
        .eq('id', 1).maybeSingle(),
    ]);
    if (categoryResult.error) setError(categoryResult.error.message);
    else {
      const rows = (categoryResult.data || []) as Category[];
      setCategories(rows);
      setCategoryDrafts(Object.fromEntries(rows.map((category) => [category.id, {
        rate: String(category.usdt_inr_rate),
        funds: String(category.available_funds_inr),
      }])));
    }
    if (settingsResult.error) {
      setError(settingsResult.error.message);
      return;
    }
    const value = settingsResult.data as DepositSettings | null;
    setSettings(value);
    setAddress(value?.deposit_address || '');
    setNetwork(value?.deposit_network || 'TRC20');
    setPaymentInstructions(value?.payment_instructions || '');
    setPayoutInstructions(value?.payout_instructions || '');
    setAllowMqr(value?.allow_mqr ?? true);
    setAllowBankAccount(value?.allow_bank_account ?? true);
  }, []);

  const refresh = useCallback(async () => {
    setError('');
    await Promise.all([loadConfig(), loadRequests()]);
    setLoading(false);
  }, [loadConfig, loadRequests]);

  const loadDetail = useCallback(async (request: ExchangeRequest) => {
    setProofUrl('');
    setMqrUrl('');
    const [historyResult, notesResult] = await Promise.all([
      supabase.from('exchange_request_status_history').select('id,status_before,status_after,created_at')
        .eq('request_id', request.id).order('created_at', { ascending: true }),
      supabase.from('exchange_admin_notes').select('id,note,created_at')
        .eq('request_id', request.id).order('created_at', { ascending: true }),
    ]);
    if (historyResult.error) setError(historyResult.error.message);
    else setHistory((historyResult.data || []) as History[]);
    if (notesResult.error) setError(notesResult.error.message);
    else setNotes((notesResult.data || []) as AdminNote[]);
    const proofPath = request.proof_path;
    if (proofPath) {
      const { data, error: signedError } = await supabase.storage
        .from('exchange-private').createSignedUrl(proofPath, 600);
      if (signedError) setError(`Could not load the payment screenshot: ${signedError.message}`);
      else setProofUrl(data.signedUrl);
    }
    const mqrPath = request.payment_method_snapshot.mqr_path;
    if (mqrPath) {
      const { data, error: signedError } = await supabase.storage
        .from('exchange-private').createSignedUrl(mqrPath, 600);
      if (signedError) setError(`Could not load the user's MQR image: ${signedError.message}`);
      else setMqrUrl(data.signedUrl);
    }
    setStatusDraft('');
    setStatusConfirmed(false);
    setNoteDraft('');
    setStatusNoteDraft('');
  }, []);

  useEffect(() => {
    void refresh();
    const channel = supabase.channel(`exchange-admin-${userId}-${crypto.randomUUID()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'exchange_requests' }, () => { void loadRequests(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'exchange_categories' }, () => { void loadConfig(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'exchange_deposit_settings' }, () => { void loadConfig(); })
      .subscribe();
    return () => { void supabase.removeChannel(channel); };
  }, [loadConfig, loadRequests, refresh, userId]);

  useEffect(() => {
    if (selectedRequest) void loadDetail(selectedRequest);
  }, [loadDetail, selectedRequest]);

  useEffect(() => {
    let active = true;
    if (!settings?.deposit_qr_path) {
      setAdminQrUrl('');
      return;
    }
    void supabase.storage.from('exchange-private').createSignedUrl(settings.deposit_qr_path, 600)
      .then(({ data, error: signedError }) => {
        if (!active) return;
        if (signedError) setError(`Could not load the saved deposit QR image: ${signedError.message}`);
        else setAdminQrUrl(data.signedUrl);
      });
    return () => { active = false; };
  }, [settings?.deposit_qr_path]);

  async function saveCategory(event: FormEvent<HTMLFormElement>, category: Category) {
    event.preventDefault();
    const rate = categoryDrafts[category.id]?.rate ?? String(category.usdt_inr_rate);
    const funds = categoryDrafts[category.id]?.funds ?? String(category.available_funds_inr);
    if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(rate) || !/^\d{1,16}(?:\.\d{1,2})?$/.test(funds)) {
      setError('Enter a non-negative rate (up to 6 decimals) and available funds (up to 2 decimals).');
      return;
    }
    setBusy(`category-${category.id}`);
    setError('');
    setSuccess('');
    const { data: savedCategory, error: saveError } = await supabase.from('exchange_categories').update({
      usdt_inr_rate: rate,
      available_funds_inr: funds,
      enabled: category.enabled,
      updated_by: userId,
      updated_at: new Date().toISOString(),
    }).eq('id', category.id)
      .select('id,usdt_inr_rate,available_funds_inr,enabled')
      .single();
    setBusy('');
    if (saveError) {
      setError(`Could not save ${category.name}: ${saveError.message}`);
      return;
    }
    if (!savedCategory) {
      setError(`Could not save ${category.name}: Supabase returned no updated category row.`);
      return;
    }
    await loadConfig();
    setSuccess(
      `${category.name} saved: rate ${rateRupees(Number(savedCategory.usdt_inr_rate))} per USDT; `
      + `available funds ${rupees(Number(savedCategory.available_funds_inr))}.`,
    );
  }

  async function saveDepositSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy('deposit-settings');
    setError('');
    setSuccess('');
    let qrPath = removeQr ? null : settings?.deposit_qr_path || null;
    if (qrFile) {
      qrPath = `settings/deposit-qr/${crypto.randomUUID()}`;
      const { error: uploadError } = await supabase.storage.from('exchange-private')
        .upload(qrPath, qrFile, { contentType: qrFile.type || undefined, upsert: false });
      if (uploadError) {
        setBusy('');
        setError(`Could not upload the deposit QR image: ${uploadError.message}`);
        return;
      }
    }
    const { error: saveError } = await supabase.from('exchange_deposit_settings').update({
      deposit_address: address.trim() || null,
      deposit_network: network,
      deposit_qr_path: qrPath,
      payment_instructions: paymentInstructions.trim(),
      payout_instructions: payoutInstructions.trim(),
      allow_mqr: allowMqr,
      allow_bank_account: allowBankAccount,
      updated_by: userId,
      updated_at: new Date().toISOString(),
    }).eq('id', 1);
    setBusy('');
    if (saveError) {
      setError(`QR may have uploaded, but deposit settings were not saved: ${saveError.message}`);
      return;
    }
    setQrFile(null);
    setRemoveQr(false);
    setSuccess('Deposit and payout instructions saved.');
    await loadConfig();
  }

  async function updateStatus(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedRequest || !statusDraft) return;
    setBusy('status');
    setError('');
    const { error: statusError } = await supabase.rpc('update_exchange_request_status', {
      p_request_id: selectedRequest.id,
      p_status: statusDraft,
      p_internal_note: statusNoteDraft.trim() || null,
    });
    setBusy('');
    if (statusError) {
      setError(statusError.message);
      return;
    }
    setSuccess(`Request status updated to ${statusNames[statusDraft] || statusDraft}.`);
    setNoteDraft('');
    setStatusNoteDraft('');
    setStatusDraft('');
    setStatusConfirmed(false);
    await loadRequests();
  }

  async function addNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedRequest || !noteDraft.trim()) return;
    setBusy('note');
    setError('');
    const { error: noteError } = await supabase.from('exchange_admin_notes').insert({
      request_id: selectedRequest.id,
      note: noteDraft.trim(),
      created_by: userId,
    });
    setBusy('');
    if (noteError) {
      setError(noteError.message);
      return;
    }
    setNoteDraft('');
    setSuccess('Internal note added.');
    await loadDetail(selectedRequest);
  }

  const requiresConfirmation = statusDraft === 'deposit_verified' || statusDraft === 'payout_sent';

  return (
    <section className="exchange-page exchange-management">
      <header className="exchange-heading">
        <div><div className="eyebrow">SUPER ADMIN</div><h1>Exchange Management</h1><p>Rates, liquidity, deposit instructions and request verification.</p></div>
        <button className="secondary" type="button" onClick={() => void refresh()} disabled={loading}><RefreshCw size={16} /> Refresh</button>
      </header>
      {error && <div className="exchange-notice error" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss error">×</button></div>}
      {success && <div className="exchange-notice success" role="status">{success}<button onClick={() => setSuccess('')} aria-label="Dismiss message">×</button></div>}
      {loading ? <div className="panel exchange-loading">Loading exchange management…</div> : <>
        <section className="panel exchange-admin-categories">
          <div className="exchange-section-title"><div><h2>Category configuration</h2><p>Available funds are the configured total; reserved request amounts are subtracted on the user page.</p></div></div>
          <div className="exchange-admin-grid">
            {categories.map((category) => <form className="exchange-admin-category" key={category.id} onSubmit={(event) => void saveCategory(event, category)}>
              <div className="exchange-category-top"><h3>{category.name}</h3>{category.review_only && <span className="admin-label">Review only</span>}</div>
              <label>USDT → INR rate<input type="text" inputMode="decimal" value={categoryDrafts[category.id]?.rate ?? category.usdt_inr_rate} onChange={(event) => setCategoryDrafts((current) => ({ ...current, [category.id]: { ...current[category.id], rate: event.target.value, funds: current[category.id]?.funds ?? String(category.available_funds_inr) } }))} required /></label>
              <label>Available funds (INR)<input type="text" inputMode="decimal" value={categoryDrafts[category.id]?.funds ?? category.available_funds_inr} onChange={(event) => setCategoryDrafts((current) => ({ ...current, [category.id]: { ...current[category.id], rate: current[category.id]?.rate ?? String(category.usdt_inr_rate), funds: event.target.value } }))} required /></label>
              <p className="exchange-reserved">Reserved: {rupees(Number(category.reserved_funds_inr))} · Requestable: {rupees(Math.max(0, Number(category.available_funds_inr) - Number(category.reserved_funds_inr)))}</p>
              <label className="exchange-toggle"><input type="checkbox" checked={category.enabled} onChange={(event) => setCategories((current) => current.map((item) => item.id === category.id ? { ...item, enabled: event.target.checked } : item))} /> Enabled</label>
              {category.id === 'scam' && <p className="exchange-safety-note">The Scam category remains blocked by the database even if enabled here; status controls review visibility only.</p>}
              <button className="primary" type="submit" disabled={busy !== ''}>{busy === `category-${category.id}` ? 'Saving…' : <><Save size={15} /> Save category</>}</button>
            </form>)}
          </div>
        </section>

        <section className="panel exchange-deposit-admin">
          <div className="exchange-section-title"><div><h2>Deposit and payout settings</h2><p>The QR image remains in private storage and is available only through authenticated access.</p></div></div>
          <form className="exchange-admin-settings" onSubmit={(event) => void saveDepositSettings(event)}>
            <label>USDT deposit address<input value={address} onChange={(event) => setAddress(event.target.value)} maxLength={256} /></label>
            <label>Deposit network<select value={network} onChange={(event) => setNetwork(event.target.value)}><option value="TRC20">TRC20</option><option value="ERC20">ERC20</option><option value="BEP20">BEP20</option></select></label>
            <label className="file-picker"><Upload size={17} />{qrFile?.name || (settings?.deposit_qr_path ? 'Replace private deposit QR image' : 'Upload private deposit QR image')}<input type="file" onChange={(event) => { setQrFile(event.target.files?.[0] || null); setRemoveQr(false); }} /></label>
            {settings?.deposit_qr_path && <label className="exchange-toggle"><input type="checkbox" checked={removeQr} onChange={(event) => { setRemoveQr(event.target.checked); if (event.target.checked) setQrFile(null); }} /> Remove current deposit QR</label>}
            {adminQrUrl && !removeQr && <img className="method-image-preview" src={adminQrUrl} alt="Current private USDT deposit QR code" />}
            <label>Deposit payment instructions<textarea rows={3} value={paymentInstructions} onChange={(event) => setPaymentInstructions(event.target.value)} maxLength={4000} /></label>
            <label>Payout / payment instructions<textarea rows={3} value={payoutInstructions} onChange={(event) => setPayoutInstructions(event.target.value)} maxLength={4000} /></label>
            <label className="exchange-toggle"><input type="checkbox" checked={allowMqr} onChange={(event) => setAllowMqr(event.target.checked)} /> Allow MQR payment methods</label>
            <label className="exchange-toggle"><input type="checkbox" checked={allowBankAccount} onChange={(event) => setAllowBankAccount(event.target.checked)} /> Allow bank account payment methods</label>
            <button className="primary" type="submit" disabled={busy !== ''}>{busy === 'deposit-settings' ? 'Saving…' : <><Save size={15} /> Save deposit settings</>}</button>
          </form>
        </section>

        <section className="panel exchange-admin-requests">
          <div className="exchange-section-title"><div><h2>All exchange requests</h2><p>Payment proof is a screenshot only; confirm deposits against a reliable on-chain source.</p></div><span className="admin-label">{requests.length} shown · max 200</span></div>
          {!requests.length ? <p className="empty">No exchange requests.</p> : <div className="exchange-admin-request-list">
            {requests.map((request) => <article className={`exchange-admin-request${selectedId === request.id ? ' current' : ''}`} key={request.id}>
              <button type="button" className="exchange-admin-request-summary" onClick={() => setSelectedId(request.id)}>
                <span><b>#{request.id.slice(0, 8)} · {owners[request.user_id] || 'Loading user…'}</b><small>{new Date(request.created_at).toLocaleString()} · {request.category_id.replace('_', ' ')}</small></span>
                <span><b>{usdt(Number(request.usdt_amount))}</b><small>{rupees(Number(request.inr_amount))} · Rate {rateRupees(Number(request.rate_snapshot))}</small></span>
                <span className={`exchange-state status-${request.status}`}>{statusNames[request.status] || request.status}</span>
              </button>
              {selectedId === request.id && <div className="exchange-admin-detail">
                <div className="exchange-request-meta"><span>Deposit verification: {request.deposit_verification_status}</span><span>Payout: {request.payout_status.replace('_', ' ')}</span><span>Payment method: {request.payment_method_type === 'mqr' ? 'MQR image' : 'Bank details'}</span></div>
                <div className="exchange-admin-proof-grid">
                  {proofUrl ? <a href={proofUrl} target="_blank" rel="noopener noreferrer" className="proof-link"><img src={proofUrl} alt="User-submitted payment screenshot" /><span>Open payment screenshot <ExternalLink size={14} /></span></a> : <p className="muted">{request.proof_path ? 'Loading payment proof…' : 'No payment proof submitted.'}</p>}
                  <div className="exchange-payment-snapshot">
                    <h4>Payment method snapshot</h4>
                    {request.payment_method_type === 'mqr'
                      ? mqrUrl ? <img className="method-image-preview" src={mqrUrl} alt="User payment MQR" /> : <p className="muted">Loading MQR…</p>
                      : <dl>
                        <div><dt>Bank name</dt><dd>{request.payment_method_snapshot.bank_name}</dd></div>
                        <div><dt>Account holder</dt><dd>{request.payment_method_snapshot.account_holder_name}</dd></div>
                        <div><dt>IFSC</dt><dd>{request.payment_method_snapshot.ifsc_code}</dd></div>
                        <div><dt>Account number</dt><dd>{request.payment_method_snapshot.account_number}</dd></div>
                      </dl>}
                    {request.deposit_address_snapshot && <p className="exchange-safety-note">Deposit: {request.deposit_network} · {request.deposit_address_snapshot}</p>}
                  </div>
                </div>
                <div className="exchange-admin-history">
                  <div><h4>Status history</h4>{history.map((item) => <p key={item.id}><b>{item.status_before ? `${statusNames[item.status_before] || item.status_before} → ` : ''}{statusNames[item.status_after] || item.status_after}</b><small>{new Date(item.created_at).toLocaleString()}</small></p>)}</div>
                  <div><h4>Internal notes</h4>{notes.map((item) => <p key={item.id}>{item.note}<small>{new Date(item.created_at).toLocaleString()}</small></p>)}
                    <form onSubmit={(event) => void addNote(event)}><label>Add internal note<textarea value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} maxLength={4000} rows={3} /></label><button className="secondary" type="submit" disabled={!noteDraft.trim() || busy !== ''}>Add note</button></form>
                  </div>
                </div>
                {nextStatuses[request.status]?.length > 0 && <form className="exchange-admin-status" onSubmit={(event) => void updateStatus(event)}>
                  <label>Update request status<select value={statusDraft} required onChange={(event) => { setStatusDraft(event.target.value); setStatusConfirmed(false); }}>
                    <option value="">Select next status</option>
                    {nextStatuses[request.status].map((status) => <option value={status} key={status}>{statusNames[status]}</option>)}
                  </select></label>
                  {requiresConfirmation && <label className="exchange-confirm">
                    <input type="checkbox" checked={statusConfirmed} onChange={(event) => setStatusConfirmed(event.target.checked)} />
                    {statusDraft === 'deposit_verified'
                      ? 'I verified the on-chain transaction using a reliable source.'
                      : 'I confirm the INR payout has actually been sent.'}
                  </label>}
                  <label>Internal note for this status change<textarea value={statusNoteDraft} onChange={(event) => setStatusNoteDraft(event.target.value)} maxLength={4000} rows={2} /></label>
                  <button className="primary" type="submit" disabled={!statusDraft || (requiresConfirmation && !statusConfirmed) || busy !== '' || request.status === 'payout_sent'}>
                    {busy === 'status' ? 'Saving…' : <><ShieldCheck size={15} /> Save status</>}
                  </button>
                </form>}
                {request.status === 'payout_sent' && <p className="exchange-safety-note"><Check size={15} /> Payout marked sent. The user must acknowledge receipt to complete the request.</p>}
              </div>}
            </article>)}
          </div>}
        </section>
      </>}
    </section>
  );
}
