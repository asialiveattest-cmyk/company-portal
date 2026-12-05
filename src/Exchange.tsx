import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowLeftRight, Check, Clock3, Copy, ExternalLink, ImagePlus, RefreshCw, ShieldAlert, Trash2, Upload, Wallet } from 'lucide-react';
import { Upload as TusUpload } from 'tus-js-client';
import { supabase } from './supabase';
import './exchange.css';

type Role = 'user' | 'employee' | 'super_admin';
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
type PaymentMethod = {
  id: string;
  user_id: string;
  method_type: 'mqr' | 'bank_account';
  mqr_path: string | null;
  bank_name: string | null;
  account_holder_name: string | null;
  ifsc_code: string | null;
  account_number: string | null;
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
  deposit_qr_path_snapshot: string | null;
  payment_instructions_snapshot: string | null;
  proof_path: string | null;
  status: string;
  deposit_verification_status: string;
  payout_status: string;
  proof_submitted_at: string | null;
  created_at: string;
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

export default function Exchange({ userId, role }: { userId: string; role: Role }) {
  const canExchange = role === 'user';
  const [categories, setCategories] = useState<Category[]>([]);
  const [settings, setSettings] = useState<DepositSettings | null>(null);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [methodImages, setMethodImages] = useState<Record<string, string>>({});
  const [requests, setRequests] = useState<ExchangeRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [busy, setBusy] = useState(false);
  const [workflowOpen, setWorkflowOpen] = useState(false);
  const [selectedCategoryId, setSelectedCategoryId] = useState('');
  const [activeRequestId, setActiveRequestId] = useState('');
  const [amount, setAmount] = useState('');
  const [selectedMethodId, setSelectedMethodId] = useState('');
  const [methodType, setMethodType] = useState<'mqr' | 'bank_account'>('mqr');
  const [methodFile, setMethodFile] = useState<File | null>(null);
  const [methodPreview, setMethodPreview] = useState('');
  const [editingMethod, setEditingMethod] = useState<PaymentMethod | null>(null);
  const [bankDetails, setBankDetails] = useState({ bank_name: '', account_holder_name: '', ifsc_code: '', account_number: '' });
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [proofPreview, setProofPreview] = useState('');
  const [proofUploadProgress, setProofUploadProgress] = useState<number | null>(null);
  const [proofUploadStage, setProofUploadStage] = useState('');
  const [proofSubmissionBusy, setProofSubmissionBusy] = useState(false);
  const [depositQrUrl, setDepositQrUrl] = useState('');
  const [remainingSeconds, setRemainingSeconds] = useState(20 * 60);
  const proofUploadLock = useRef(false);
  const proofFileInput = useRef<HTMLInputElement>(null);

  const selectedCategory = categories.find((category) => category.id === selectedCategoryId);
  const activeRequest = requests.find((request) => request.id === activeRequestId
    && !['completed', 'rejected', 'cancelled'].includes(request.status));
  const allowedMethods = methods.filter((method) => method.method_type === 'mqr'
    ? settings?.allow_mqr : settings?.allow_bank_account);
  const estimate = useMemo(() => {
    const numericAmount = Number(amount);
    if (!selectedCategory || !Number.isFinite(numericAmount) || numericAmount <= 0) return 0;
    return Math.round(numericAmount * Number(selectedCategory.usdt_inr_rate) * 100) / 100;
  }, [amount, selectedCategory]);

  const loadPublicSettings = useCallback(async () => {
    const [categoryResult, settingsResult] = await Promise.all([
      supabase.from('exchange_categories').select('*').order('id'),
      supabase.from('exchange_deposit_settings')
        .select('deposit_address,deposit_network,deposit_qr_path,payment_instructions,payout_instructions,allow_mqr,allow_bank_account')
        .eq('id', 1)
        .maybeSingle(),
    ]);
    if (categoryResult.error) setError(categoryResult.error.message);
    else setCategories((categoryResult.data || []) as Category[]);
    if (settingsResult.error) setError(settingsResult.error.message);
    else setSettings(settingsResult.data as DepositSettings | null);
  }, []);

  const loadMethods = useCallback(async () => {
    if (!canExchange) return;
    const { data, error: methodError } = await supabase.from('exchange_payment_methods')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });
    if (methodError) {
      setError(methodError.message);
      return;
    }
    const rows = (data || []) as PaymentMethod[];
    setMethods(rows);
    const images = await Promise.all(rows.filter((method) => method.mqr_path).map(async (method) => {
      const { data: signed, error: signedError } = await supabase.storage
        .from('exchange-private').createSignedUrl(method.mqr_path!, 600);
      if (signedError) {
        setError(`Could not load an MQR image: ${signedError.message}`);
        return [method.id, ''] as const;
      }
      return [method.id, signed.signedUrl] as const;
    }));
    setMethodImages(Object.fromEntries(images));
    setSelectedMethodId((current) => current || rows[0]?.id || '');
  }, [canExchange, userId]);

  const loadRequests = useCallback(async () => {
    const { data, error: requestError } = await supabase.from('exchange_requests')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(50);
    if (requestError) {
      setError(requestError.message);
      return;
    }
    const rows = (data || []) as ExchangeRequest[];
    setRequests(rows);
    const resumable = rows.find((request) => !['completed', 'rejected', 'cancelled'].includes(request.status));
    setActiveRequestId((current) => current && rows.some((request) => request.id === current
      && !['completed', 'rejected', 'cancelled'].includes(request.status))
      ? current : resumable?.id || '');
  }, [userId]);

  const refresh = useCallback(async () => {
    setError('');
    await Promise.all([loadPublicSettings(), loadMethods(), loadRequests()]);
    setLoading(false);
  }, [loadMethods, loadPublicSettings, loadRequests]);

  useEffect(() => {
    void refresh();
    const channel = supabase.channel(`exchange-${userId}-${crypto.randomUUID()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'exchange_categories' }, () => { void loadPublicSettings(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'exchange_deposit_settings' }, () => { void loadPublicSettings(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'exchange_requests', filter: `user_id=eq.${userId}` }, () => { void loadRequests(); })
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [loadPublicSettings, loadRequests, refresh, userId]);

  useEffect(() => {
    let active = true;
    const path = settings?.deposit_qr_path;
    if (!path) {
      setDepositQrUrl('');
      return;
    }
    void supabase.storage.from('exchange-private').createSignedUrl(path, 600).then(({ data, error: qrError }) => {
      if (!active) return;
      if (qrError) setError(`Could not load the USDT deposit QR image: ${qrError.message}`);
      setDepositQrUrl(data?.signedUrl || '');
    });
    return () => { active = false; };
  }, [settings?.deposit_qr_path]);

  useEffect(() => {
    if (!proofFile) {
      setProofPreview('');
      return;
    }
    const previewUrl = URL.createObjectURL(proofFile);
    setProofPreview(previewUrl);
    return () => URL.revokeObjectURL(previewUrl);
  }, [proofFile]);

  useEffect(() => {
    if (!activeRequest?.proof_submitted_at) {
      setRemainingSeconds(0);
      return;
    }
    const updateCountdown = () => {
      const elapsed = Math.floor((Date.now() - new Date(activeRequest.proof_submitted_at!).getTime()) / 1000);
      setRemainingSeconds(Math.max(0, 20 * 60 - elapsed));
    };
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 1000);
    return () => window.clearInterval(timer);
  }, [activeRequest?.proof_submitted_at]);

  useEffect(() => {
    if (selectedMethodId && !allowedMethods.some((method) => method.id === selectedMethodId)) {
      setSelectedMethodId(allowedMethods[0]?.id || '');
    } else if (!selectedMethodId && allowedMethods.length) {
      setSelectedMethodId(allowedMethods[0].id);
    }
  }, [allowedMethods, selectedMethodId]);

  function resetMethodForm() {
    setEditingMethod(null);
    setMethodType('mqr');
    setMethodFile(null);
    setMethodPreview('');
    setBankDetails({ bank_name: '', account_holder_name: '', ifsc_code: '', account_number: '' });
  }

  function startEditMethod(method: PaymentMethod) {
    setEditingMethod(method);
    setMethodType(method.method_type);
    setMethodFile(null);
    setMethodPreview(method.mqr_path ? methodImages[method.id] || '' : '');
    setBankDetails({
      bank_name: method.bank_name || '',
      account_holder_name: method.account_holder_name || '',
      ifsc_code: method.ifsc_code || '',
      account_number: method.account_number || '',
    });
  }

  async function saveMethod(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canExchange) return;
    setBusy(true);
    setError('');
    setSuccess('');
    let mqrPath = editingMethod?.mqr_path || null;
    if (methodType === 'mqr' && methodFile) {
      mqrPath = `users/${userId}/payment-methods/${crypto.randomUUID()}`;
      const { error: uploadError } = await supabase.storage.from('exchange-private')
        .upload(mqrPath, methodFile, { contentType: methodFile.type || undefined, upsert: false });
      if (uploadError) {
        setBusy(false);
        setError(`Could not upload the MQR image: ${uploadError.message}`);
        return;
      }
    }
    if (methodType === 'mqr' && !mqrPath) {
      setBusy(false);
      setError('Choose an MQR image before saving this payment method.');
      return;
    }
    const details = methodType === 'mqr'
      ? { method_type: methodType, mqr_path: mqrPath, bank_name: null, account_holder_name: null, ifsc_code: null, account_number: null }
      : {
          method_type: methodType,
          mqr_path: null,
          bank_name: bankDetails.bank_name.trim(),
          account_holder_name: bankDetails.account_holder_name.trim(),
          ifsc_code: bankDetails.ifsc_code.trim().toUpperCase(),
          account_number: bankDetails.account_number.trim(),
        };
    const result = editingMethod
      ? await supabase.from('exchange_payment_methods').update({ ...details, updated_at: new Date().toISOString() })
          .eq('id', editingMethod.id).eq('user_id', userId).select('id').single()
      : await supabase.from('exchange_payment_methods').insert({ ...details, user_id: userId }).select('id').single();
    if (result.error) {
      setBusy(false);
      setError(`Could not save the payment method: ${result.error.message}`);
      return;
    }
    setSelectedMethodId(result.data.id);
    setBusy(false);
    setSuccess(editingMethod ? 'Payment method updated.' : 'Payment method saved.');
    resetMethodForm();
    await loadMethods();
  }

  async function deleteMethod(method: PaymentMethod) {
    if (!canExchange) return;
    setBusy(true);
    const { error: deleteError } = await supabase.from('exchange_payment_methods')
      .delete().eq('id', method.id).eq('user_id', userId);
    setBusy(false);
    if (deleteError) {
      setError(`Could not remove the payment method: ${deleteError.message}`);
      return;
    }
    if (selectedMethodId === method.id) setSelectedMethodId('');
    if (editingMethod?.id === method.id) resetMethodForm();
    setSuccess('Payment method removed.');
    await loadMethods();
  }

  async function createRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canExchange || !selectedCategory) return;
    const amountValue = amount.trim();
    if (!/^(?:\d{1,12})(?:\.\d{1,6})?$/.test(amountValue) || Number(amountValue) <= 0) {
      setError('Enter a positive USDT amount with up to 6 decimal places.');
      return;
    }
    setBusy(true);
    setError('');
    setSuccess('');
    const { data, error: createError } = await supabase.rpc('create_exchange_request', {
      p_category_id: selectedCategory.id,
      p_usdt_amount: amountValue,
      p_payment_method_id: selectedMethodId,
    });
    setBusy(false);
    if (createError) {
      setError(createError.message);
      return;
    }
    setActiveRequestId(data as string);
    setSuccess('Exchange request created. Review the deposit details before sending USDT.');
    await loadRequests();
  }

  async function submitProof(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canExchange || !activeRequest || !proofFile || proofUploadLock.current) return;
    proofUploadLock.current = true;
    setProofSubmissionBusy(true);
    setError('');
    setSuccess('');
    setProofUploadProgress(0);
    setProofUploadStage('Preparing secure upload…');

    try {
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw sessionError;
      if (!session?.access_token) throw new Error('Your session has expired. Sign in again to upload a screenshot.');

      const path = `users/${userId}/proofs/${crypto.randomUUID()}`;
      const uploader = new TusUpload(proofFile, {
        endpoint: `${import.meta.env.VITE_SUPABASE_URL.replace(/\/+$/, '')}/storage/v1/upload/resumable`,
        headers: {
          authorization: `Bearer ${session.access_token}`,
          apikey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
        },
        metadata: {
          bucketName: 'exchange-private',
          objectName: path,
          contentType: proofFile.type || 'application/octet-stream',
          cacheControl: '3600',
        },
        chunkSize: 6 * 1024 * 1024,
        retryDelays: [0, 3000, 5000, 10000, 20000],
        uploadDataDuringCreation: true,
        removeFingerprintOnSuccess: true,
        onProgress: (sent, total) => {
          setProofUploadProgress(total ? Math.min(100, Math.floor((sent / total) * 100)) : 0);
          setProofUploadStage('Uploading screenshot…');
        },
      });

      await new Promise<void>((resolve, reject) => {
        uploader.options.onError = reject;
        uploader.options.onSuccess = () => resolve();
        uploader.start();
      });

      setProofUploadProgress(100);
      setProofUploadStage('Submitting proof for verification…');
      const { error: submitError } = await supabase.rpc('submit_exchange_payment_proof', {
        p_request_id: activeRequest.id,
        p_proof_path: path,
      });
      if (submitError) {
        throw new Error(`Screenshot uploaded but could not be attached to the request: ${submitError.message}`);
      }

      setProofFile(null);
      if (proofFileInput.current) proofFileInput.current.value = '';
      await loadRequests();
      setSuccess('Payment screenshot submitted. It is awaiting deposit verification; a screenshot is not on-chain confirmation.');
    } catch (uploadError) {
      setError(uploadError instanceof Error
        ? uploadError.message.startsWith('Screenshot uploaded')
          ? uploadError.message
          : `Could not upload the payment screenshot: ${uploadError.message}`
        : `Could not upload the payment screenshot: ${String(uploadError)}`);
    } finally {
      proofUploadLock.current = false;
      setProofSubmissionBusy(false);
      setProofUploadProgress(null);
      setProofUploadStage('');
    }
  }

  async function cancelRequest(request: ExchangeRequest) {
    setBusy(true);
    const { error: cancelError } = await supabase.rpc('cancel_exchange_request', { p_request_id: request.id });
    setBusy(false);
    if (cancelError) setError(cancelError.message);
    else {
      setSuccess('Exchange request cancelled.');
      await loadRequests();
    }
  }

  async function acknowledgePayout(request: ExchangeRequest) {
    setBusy(true);
    const { error: acknowledgeError } = await supabase.rpc('acknowledge_exchange_payout', { p_request_id: request.id });
    setBusy(false);
    if (acknowledgeError) setError(acknowledgeError.message);
    else {
      setSuccess('Receipt acknowledged. The request is now completed.');
      await loadRequests();
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setSuccess('Copied to clipboard.');
    } catch (copyError) {
      setError(copyError instanceof Error ? `Could not copy to clipboard: ${copyError.message}` : 'Could not copy to clipboard.');
    }
  }

  const displayedAddress = settings?.deposit_address;
  const displayedNetwork = settings?.deposit_network;
  const displayedInstructions = settings?.payment_instructions;

  return (
    <section className="exchange-page">
      <header className="exchange-heading">
        <div>
          <div className="eyebrow">USDT · INR</div>
          <h1>USDT Exchange</h1>
          <p>Review current category rates and create a request when exchange is enabled.</p>
        </div>
        <button className="secondary" type="button" onClick={() => void refresh()} disabled={loading}>
          <RefreshCw size={16} /> Refresh
        </button>
      </header>

      {error && <div className="exchange-notice error" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss error">×</button></div>}
      {success && <div className="exchange-notice success" role="status">{success}<button onClick={() => setSuccess('')} aria-label="Dismiss message">×</button></div>}
      {loading ? <div className="panel exchange-loading">Loading exchange settings…</div> : <>
        <section className="exchange-funds" aria-labelledby="exchange-funds-heading">
          <div className="exchange-section-title">
            <div><h2 id="exchange-funds-heading">Available Funds</h2><p>Live INR amount available for new exchange requests.</p></div>
          </div>
          <div className="exchange-category-grid">
            {categories.map((category) => {
              const funds = Math.max(0, Number(category.available_funds_inr) - Number(category.reserved_funds_inr));
              const eligible = category.enabled && !category.review_only && category.id !== 'scam' && Number(category.usdt_inr_rate) > 0;
              return <article className={`exchange-category${category.id === 'scam' ? ' review-only' : ''}`} key={category.id}>
                <div className="exchange-category-top">
                  <span className="exchange-category-icon">{category.id === 'scam' ? <ShieldAlert size={18} /> : <ArrowLeftRight size={18} />}</span>
                  <span className={`exchange-state ${eligible ? 'enabled' : 'disabled'}`}>{category.id === 'scam' ? 'Review only' : eligible ? 'Enabled' : 'Unavailable'}</span>
                </div>
                <h3>{category.name}</h3>
                <dl>
                  <div><dt>Rate</dt><dd>{Number(category.usdt_inr_rate) > 0 ? `1 USDT = ${rateRupees(Number(category.usdt_inr_rate))}` : 'Not configured'}</dd></div>
                  <div><dt>Available funds</dt><dd>{rupees(funds)}</dd></div>
                </dl>
                {category.id === 'scam' ? <p className="exchange-blocked">Blocked for deposits, conversions, payouts and withdrawals.</p>
                  : <button className="primary" type="button" disabled={!eligible || !canExchange} onClick={() => {
                    setSelectedCategoryId(category.id);
                    setActiveRequestId('');
                    setAmount('');
                    setError('');
                    setWorkflowOpen(true);
                  }}>{canExchange ? 'Exchange' : role === 'employee' ? 'Read only' : 'Exchange'}</button>}
              </article>;
            })}
          </div>
        </section>

        {workflowOpen && <div className="exchange-modal-backdrop" role="presentation" onKeyDown={(event) => {
          if (event.key === 'Escape') setWorkflowOpen(false);
        }} onMouseDown={(event) => {
          if (event.target === event.currentTarget) setWorkflowOpen(false);
        }}>
        <section className="panel exchange-request-dialog" role="dialog" aria-modal="true" aria-labelledby="exchange-dialog-title">
          <div className="exchange-section-title"><div><h2 id="exchange-dialog-title">Exchange request</h2><p>Every request uses the rate and available-fund configuration confirmed by the server.</p></div><button className="text-button" type="button" onClick={() => setWorkflowOpen(false)}>Close</button></div>
          {!canExchange && <p className="exchange-readonly">Exchange requests are available to regular users only. This account can view shared rates.</p>}
          {selectedCategory && canExchange && !activeRequest && <div className="exchange-form">
            <div className="exchange-step-heading"><span>Step A</span><h3>{selectedCategory.name}</h3><button className="text-button" type="button" onClick={() => { setSelectedCategoryId(''); setWorkflowOpen(false); }}>Change category</button></div>
            <p className="exchange-rate-note">Current rate: <b>1 USDT = {rateRupees(Number(selectedCategory.usdt_inr_rate))}</b> · Available: <b>{rupees(Math.max(0, Number(selectedCategory.available_funds_inr) - Number(selectedCategory.reserved_funds_inr)))}</b></p>

            <div className="exchange-step-heading"><span>Step B</span><h3>Choose or add a payment method</h3></div>
            {allowedMethods.length > 0 && <div className="exchange-method-options">
              {allowedMethods.map((method) => <label className={`exchange-method-option${selectedMethodId === method.id ? ' selected' : ''}`} key={method.id}>
                <input type="radio" name="exchange-payment-method" value={method.id} checked={selectedMethodId === method.id} onChange={() => setSelectedMethodId(method.id)} />
                <span><b>{method.method_type === 'mqr' ? 'MQR image' : method.bank_name}</b><small>{method.method_type === 'mqr' ? 'Saved payment QR' : `${method.account_holder_name} · ${method.ifsc_code}`}</small></span>
              </label>)}
            </div>}
            {!allowedMethods.length && <p className="exchange-readonly">No exchange payment method is currently enabled by an administrator.</p>}
            {methods.map((method) => method.id === selectedMethodId && method.method_type === 'mqr' && methodImages[method.id] &&
              <img className="method-image-preview" key={`preview-${method.id}`} src={methodImages[method.id]} alt="Saved MQR payment code" />)}
            {methods.map((method) => <div className="exchange-method-actions" key={`actions-${method.id}`}>
              {method.id === selectedMethodId && <button className="text-button" type="button" onClick={() => startEditMethod(method)}>Replace / edit</button>}
              <button className="text-button danger-text" type="button" disabled={busy} onClick={() => void deleteMethod(method)}><Trash2 size={14} /> Remove</button>
            </div>)}

            <details className="exchange-add-method" open={!methods.length || !!editingMethod}>
              <summary>{editingMethod ? 'Edit payment method' : methods.length ? 'Add another payment method' : 'Add payment method'}</summary>
              <form className="exchange-form" onSubmit={(event) => void saveMethod(event)}>
                <label>Payment method<select value={methodType} onChange={(event) => setMethodType(event.target.value as 'mqr' | 'bank_account')}><option value="mqr">MQR image</option><option value="bank_account">Bank details</option></select></label>
                {methodType === 'mqr' ? <>
                  <label className="file-picker"><ImagePlus size={17} />{methodFile?.name || (editingMethod?.mqr_path ? 'Choose replacement MQR image' : 'Choose MQR image')}<input type="file" onChange={(event) => {
                    const file = event.target.files?.[0] || null;
                    setMethodFile(file);
                    setMethodPreview(file ? URL.createObjectURL(file) : '');
                  }} /></label>
                  {(methodPreview || (editingMethod?.mqr_path && methodImages[editingMethod.id])) && <div className="exchange-preview-wrap">
                    <img className="method-image-preview" src={methodPreview || methodImages[editingMethod!.id]} alt="MQR image preview" />
                    {methodFile && <button type="button" className="text-button" onClick={() => { URL.revokeObjectURL(methodPreview); setMethodFile(null); setMethodPreview(''); }}>Remove selected image</button>}
                  </div>}
                </> : <div className="exchange-bank-grid">
                  <label>Bank name<input required minLength={2} maxLength={120} value={bankDetails.bank_name} onChange={(event) => setBankDetails({ ...bankDetails, bank_name: event.target.value })} /></label>
                  <label>Account holder name<input required minLength={2} maxLength={120} value={bankDetails.account_holder_name} onChange={(event) => setBankDetails({ ...bankDetails, account_holder_name: event.target.value })} /></label>
                  <label>IFSC code<input required minLength={11} maxLength={11} pattern="[A-Za-z]{4}0[A-Za-z0-9]{6}" value={bankDetails.ifsc_code} onChange={(event) => setBankDetails({ ...bankDetails, ifsc_code: event.target.value.toUpperCase() })} /></label>
                  <label>Account number<input required minLength={4} maxLength={34} pattern="[A-Za-z0-9/-]{4,34}" value={bankDetails.account_number} onChange={(event) => setBankDetails({ ...bankDetails, account_number: event.target.value })} /></label>
                </div>}
                <div className="exchange-inline-actions">
                  <button className="primary" type="submit" disabled={busy}>{busy ? 'Saving…' : editingMethod ? 'Save changes' : 'Save payment method'}</button>
                  {editingMethod && <button className="secondary" type="button" onClick={resetMethodForm}>Cancel edit</button>}
                </div>
              </form>
            </details>

            <form className="exchange-submit-form" onSubmit={(event) => void createRequest(event)}>
              <label>USDT amount<input type="text" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="0.00" required /></label>
              <div className="exchange-calculation">
                <div><span>Entered amount</span><b>{amount && Number.isFinite(Number(amount)) ? usdt(Number(amount)) : '—'}</b></div>
                <div><span>Conversion rate</span><b>1 USDT = {rateRupees(Number(selectedCategory.usdt_inr_rate))}</b></div>
                <div><span>Calculated INR amount</span><b>{estimate > 0 ? rupees(estimate) : '—'}</b></div>
                <strong>You will receive this amount, subject to deposit and payout verification.</strong>
              </div>
              <button className="primary" type="submit" disabled={busy || !selectedMethodId || !amount}>{busy ? 'Creating…' : 'Agree and Continue'}</button>
            </form>
          </div>}

          {activeRequest && <div className="deposit-step">
            <div className="exchange-step-heading"><span>{activeRequest.proof_path ? 'Steps D–G' : 'Steps D–E'}</span><h3>Deposit instructions</h3></div>
            <div className="deposit-summary">
              <div><span>Request</span><b>#{activeRequest.id.slice(0, 8)}</b></div>
              <div><span>Category</span><b>{categories.find((category) => category.id === activeRequest.category_id)?.name || activeRequest.category_id}</b></div>
              <div><span>Exact USDT amount</span><b>{usdt(Number(activeRequest.usdt_amount))}</b></div>
              <div><span>Rate snapshot</span><b>1 USDT = {rateRupees(Number(activeRequest.rate_snapshot))}</b></div>
              <div><span>INR estimate</span><b>{rupees(Number(activeRequest.inr_amount))}</b></div>
            </div>
            {displayedAddress ? <>
              <div className="deposit-address"><div><span>Latest saved deposit address · {displayedNetwork || 'Network'}</span><code>{displayedAddress}</code></div>
                {!activeRequest.proof_path && <button className="secondary" type="button" onClick={() => void copy(displayedAddress)}><Copy size={15} /> Copy address</button>}</div>
              {!activeRequest.proof_path && <div className="wallet-actions">
                <button className="secondary" type="button" onClick={() => void copy(String(activeRequest.usdt_amount))}><Copy size={15} /> Copy USDT amount</button>
                {displayedNetwork === 'TRC20' && <a className="primary wallet-link" href={`https://link.trustwallet.com/send?asset=c195_tron&address=${encodeURIComponent(displayedAddress)}&amount=${encodeURIComponent(String(activeRequest.usdt_amount))}`} target="_blank" rel="noopener noreferrer"><Wallet size={15} /> Pay / open supported wallet <ExternalLink size={14} /></a>}
              </div>}
              {depositQrUrl && <img className="deposit-qr" src={depositQrUrl} alt="Current private USDT deposit QR code" />}
              {displayedInstructions && <p className="deposit-instructions">{displayedInstructions}</p>}
              {!activeRequest.proof_path && <p className="exchange-safety-note">The wallet link only opens a compatible wallet when available. Review the address, network and amount there and authorize the transfer yourself. This portal never sends cryptocurrency.</p>}
            </> : <p className="exchange-notice error">Deposit address is not configured. Contact support before transferring USDT.</p>}
            {!activeRequest.proof_path && canExchange && <div className="proof-upload">
              <div className="exchange-step-heading"><span>Step F</span><h3>Upload payment screenshot</h3></div>
              <form className="proof-upload-form" onSubmit={(event) => void submitProof(event)}>
                <label className="proof-file-picker">
                  <span><ImagePlus size={18} /> Choose Payment Screenshot</span>
                  <input
                    ref={proofFileInput}
                    type="file"
                    accept="image/*"
                    aria-label="Choose Payment Screenshot"
                    disabled={proofSubmissionBusy}
                    onChange={(event) => {
                      setError('');
                      setProofFile(event.currentTarget.files?.[0] || null);
                    }}
                  />
                </label>
                {proofFile && <div className="proof-selected-file">
                  {proofPreview && <img src={proofPreview} alt="Selected payment screenshot preview" />}
                  <div><b>{proofFile.name}</b><small>{(proofFile.size / 1024 / 1024).toFixed(2)} MB</small></div>
                  {!proofSubmissionBusy && <button className="text-button" type="button" onClick={() => {
                    setProofFile(null);
                    if (proofFileInput.current) proofFileInput.current.value = '';
                  }}>Remove</button>}
                </div>}
                {proofUploadProgress !== null && <div className="proof-upload-progress" role="status" aria-live="polite">
                  <div><span>{proofUploadStage}</span><b>{proofUploadProgress}%</b></div>
                  <progress max="100" value={proofUploadProgress} aria-label="Screenshot upload progress" />
                </div>}
                <button className="primary proof-upload-submit" type="submit" disabled={busy || proofSubmissionBusy || !proofFile}>
                  <Upload size={16} />{proofSubmissionBusy ? proofUploadStage || 'Uploading…' : 'Upload Screenshot'}
                </button>
              </form>
              <p className="exchange-safety-note">A screenshot alone is not proof of an on-chain deposit. Your request remains pending until an administrator verifies the transaction using a reliable source.</p>
            </div>}
            {activeRequest.proof_path && <div className="exchange-countdown">
              <Clock3 size={18} />
              {remainingSeconds > 0
                ? <span>Support contact available in {`${String(Math.floor(remainingSeconds / 60)).padStart(2, '0')}:${String(remainingSeconds % 60).padStart(2, '0')}`}. The timer does not confirm payment.</span>
                : <a className="secondary" href="https://t.me/Ghostruepayin" target="_blank" rel="noopener noreferrer">Contact Support</a>}
            </div>}
            {activeRequest.status === 'awaiting_deposit' && <button className="text-button danger-text" type="button" disabled={busy} onClick={() => void cancelRequest(activeRequest)}>Cancel request</button>}
          </div>}
          {selectedCategory && !activeRequest && !canExchange && <p className="exchange-readonly">This role cannot create exchange requests.</p>}
        </section>
        </div>}

        <section className="panel exchange-requests">
          <div className="exchange-section-title"><div><h2>My Exchange Requests</h2><p>Your requests and their verification / payout states.</p></div></div>
          {!requests.length ? <p className="empty">You have no exchange requests yet.</p> : <div className="exchange-request-list">
            {requests.map((request) => <article className={`exchange-request-card${activeRequestId === request.id ? ' current' : ''}`} key={request.id}>
              <div className="exchange-request-main">
                <div><b>{categories.find((category) => category.id === request.category_id)?.name || request.category_id}</b><small>#{request.id.slice(0, 8)} · {new Date(request.created_at).toLocaleString()}</small></div>
                <span className={`exchange-state status-${request.status}`}>{statusNames[request.status] || request.status}</span>
              </div>
              <div className="exchange-request-numbers"><span>{usdt(Number(request.usdt_amount))}</span><b>{rupees(Number(request.inr_amount))}</b><small>Rate: {rateRupees(Number(request.rate_snapshot))} / USDT</small></div>
              <div className="exchange-request-meta"><span>Deposit verification: {request.deposit_verification_status}</span><span>Payout: {request.payout_status.replace('_', ' ')}</span></div>
              <div className="exchange-inline-actions">
                {!['completed', 'rejected', 'cancelled'].includes(request.status) && <button type="button" className="secondary" onClick={() => {
                  setSelectedCategoryId(request.category_id);
                  setActiveRequestId(request.id);
                  setWorkflowOpen(true);
                }}>{request.status === 'awaiting_deposit' ? 'Continue' : 'View request'}</button>}
                {request.status === 'payout_sent' && canExchange && <button type="button" className="primary" disabled={busy} onClick={() => void acknowledgePayout(request)}><Check size={15} /> I have received INR</button>}
                {request.status === 'payout_sent' && <p className="exchange-safety-note">Confirm only after you have actually received the INR payout.</p>}
              </div>
            </article>)}
          </div>}
          {settings?.payout_instructions && <p className="payout-instructions"><b>Payout instructions:</b> {settings.payout_instructions}</p>}
        </section>
      </>}
    </section>
  );
}
