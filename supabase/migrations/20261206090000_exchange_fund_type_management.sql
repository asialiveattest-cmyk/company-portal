begin;

alter table public.exchange_categories
	add column if not exists is_archived boolean not null default false;

alter table public.exchange_categories
	drop constraint if exists exchange_categories_id_check;
alter table public.exchange_categories
	add constraint exchange_categories_id_check
	check (id ~ '^[a-z0-9][a-z0-9_-]{1,63}$' and length(id) between 2 and 64);
alter table public.exchange_categories
	add constraint exchange_categories_name_length_check
	check (length(btrim(name)) between 2 and 80);
alter table public.exchange_categories
	add constraint exchange_categories_scam_guard
	check (
		(
			id = 'scam'
			and lower(btrim(name)) = 'scam'
			and review_only
			and not is_archived
		)
		or (
			id <> 'scam'
			and lower(btrim(name)) <> 'scam'
		)
	);

create unique index if not exists exchange_categories_name_ci_idx
	on public.exchange_categories(lower(btrim(name)));

drop policy if exists "active users read exchange categories" on public.exchange_categories;
create policy "active users read published exchange categories"
	on public.exchange_categories for select to authenticated
	using (public.is_active_user() and not is_archived);

revoke delete on public.exchange_categories from public, anon, authenticated;

create table if not exists public.exchange_category_audit (
	id bigint generated always as identity primary key,
	category_id text not null,
	action text not null check (action in ('insert', 'update', 'delete')),
	changed_by uuid references public.profiles(id) on delete set null,
	old_values jsonb,
	new_values jsonb,
	created_at timestamptz not null default now()
);

create index if not exists exchange_category_audit_category_created_idx
	on public.exchange_category_audit(category_id, created_at desc);
alter table public.exchange_category_audit enable row level security;
revoke all on public.exchange_category_audit from public, anon, authenticated;
grant select on public.exchange_category_audit to authenticated;
revoke all on sequence public.exchange_category_audit_id_seq from public, anon, authenticated;

create policy "super admins read exchange category audit"
	on public.exchange_category_audit for select to authenticated
	using (public.is_super_admin());

create or replace function public.audit_exchange_category_changes()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
	if tg_op = 'DELETE' then
		insert into public.exchange_category_audit(category_id, action, changed_by, old_values)
		values (old.id, 'delete', coalesce(auth.uid(), old.updated_by), to_jsonb(old));
		return old;
	elsif tg_op = 'INSERT' then
		insert into public.exchange_category_audit(category_id, action, changed_by, new_values)
		values (new.id, 'insert', coalesce(auth.uid(), new.updated_by), to_jsonb(new));
		return new;
	end if;

	insert into public.exchange_category_audit(category_id, action, changed_by, old_values, new_values)
	values (
		new.id,
		'update',
		coalesce(auth.uid(), new.updated_by, old.updated_by),
		to_jsonb(old),
		to_jsonb(new)
	);
	return new;
end;
$$;
revoke all on function public.audit_exchange_category_changes() from public, anon, authenticated;

drop trigger if exists exchange_categories_audit_changes on public.exchange_categories;
create trigger exchange_categories_audit_changes
	after insert or update or delete on public.exchange_categories
	for each row execute function public.audit_exchange_category_changes();

do $$
declare
	v_category record;
	v_updated_rows integer;
begin
	for v_category in
		select category_id, sum(inr_amount) as payout_amount
		from public.exchange_requests
		where status = 'payout_sent' and payout_status = 'sent'
		group by category_id
	loop
		update public.exchange_categories
		set available_funds_inr = available_funds_inr - v_category.payout_amount,
			reserved_funds_inr = reserved_funds_inr - v_category.payout_amount,
			updated_at = clock_timestamp()
		where id = v_category.category_id
			and available_funds_inr >= v_category.payout_amount
			and reserved_funds_inr >= v_category.payout_amount;
		get diagnostics v_updated_rows = row_count;
		if v_updated_rows <> 1 then
			raise exception 'Could not reconcile previously sent payouts for category %.', v_category.category_id;
		end if;
	end loop;
end;
$$;

create or replace function public.delete_exchange_category(p_category_id text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
	if auth.uid() is null or not public.is_super_admin() then
		raise exception 'Only an active Super Admin can delete a fund type.';
	end if;
	if p_category_id = 'scam' then
		raise exception 'The Scam category cannot be permanently deleted.';
	end if;
	perform 1
	from public.exchange_categories
	where id = p_category_id
	for update;
	if not found then
		raise exception 'Fund type not found.';
	end if;
	if exists (
		select 1 from public.exchange_requests
		where category_id = p_category_id
	) then
		raise exception 'Fund types with exchange history must be archived instead of deleted.';
	end if;
	delete from public.exchange_categories where id = p_category_id;
end;
$$;
revoke all on function public.delete_exchange_category(text) from public, anon;
grant execute on function public.delete_exchange_category(text) to authenticated;

create or replace function public.create_exchange_request(
	p_category_id text,
	p_usdt_amount numeric,
	p_payment_method_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user_id uuid := auth.uid();
	v_category public.exchange_categories%rowtype;
	v_method public.exchange_payment_methods%rowtype;
	v_request_id uuid;
	v_inr_amount numeric(18, 2);
	v_method_snapshot jsonb;
	v_settings public.exchange_deposit_settings%rowtype;
begin
	if v_user_id is null or not public.is_active_regular_user() then
		raise exception 'Only active regular users can create exchange requests.';
	end if;
	if p_usdt_amount is null
		or p_usdt_amount <= 0
		or p_usdt_amount > 999999999999.999999
		or p_usdt_amount <> round(p_usdt_amount, 6) then
		raise exception 'Enter a valid USDT amount.';
	end if;

	select * into v_category
	from public.exchange_categories
	where id = p_category_id
	for update;
	if not found or v_category.is_archived or not v_category.enabled
		or v_category.review_only or v_category.id = 'scam' then
		raise exception 'This exchange category is not currently available.';
	end if;
	if v_category.usdt_inr_rate <= 0 then
		raise exception 'This exchange category does not have a configured rate.';
	end if;

	select * into v_method
	from public.exchange_payment_methods
	where id = p_payment_method_id and user_id = v_user_id
	for share;
	if not found then
		raise exception 'Select one of your saved payment methods.';
	end if;
	if v_method.method_type = 'mqr' then
		if not exists (
			select 1 from storage.objects
			where bucket_id = 'exchange-private' and name = v_method.mqr_path
		) then
			raise exception 'The selected MQR image is no longer available.';
		end if;
		v_method_snapshot := jsonb_build_object(
			'method_type', v_method.method_type,
			'mqr_path', v_method.mqr_path
		);
	else
		v_method_snapshot := jsonb_build_object(
			'method_type', v_method.method_type,
			'bank_name', v_method.bank_name,
			'account_holder_name', v_method.account_holder_name,
			'ifsc_code', v_method.ifsc_code,
			'account_number', v_method.account_number
		);
	end if;
	select * into v_settings
	from public.exchange_deposit_settings
	where id = 1;
	if not found or v_settings.deposit_address is null or length(btrim(v_settings.deposit_address)) = 0 then
		raise exception 'The USDT deposit address has not been configured yet.';
	end if;
	if (v_method.method_type = 'mqr' and not v_settings.allow_mqr)
		or (v_method.method_type = 'bank_account' and not v_settings.allow_bank_account) then
		raise exception 'This payment method is currently unavailable for exchange requests.';
	end if;

	v_inr_amount := round(p_usdt_amount * v_category.usdt_inr_rate, 2);
	if v_inr_amount <= 0 then
		raise exception 'The calculated INR amount must be greater than zero.';
	end if;
	if v_inr_amount > v_category.available_funds_inr - v_category.reserved_funds_inr then
		raise exception 'The requested INR amount exceeds the available category funds.';
	end if;
	update public.exchange_categories
	set reserved_funds_inr = reserved_funds_inr + v_inr_amount,
		updated_at = clock_timestamp()
	where id = v_category.id;

	insert into public.exchange_requests(
		user_id, category_id, usdt_amount, inr_amount, rate_snapshot,
		payment_method_id, payment_method_type, payment_method_snapshot
	)
	values (
		v_user_id, v_category.id, p_usdt_amount, v_inr_amount, v_category.usdt_inr_rate,
		v_method.id, v_method.method_type, v_method_snapshot
	)
	returning id into v_request_id;

	insert into public.exchange_request_status_history(request_id, status_before, status_after, changed_by)
	values (v_request_id, null, 'awaiting_deposit', v_user_id);

	return v_request_id;
end;
$$;
revoke all on function public.create_exchange_request(text, numeric, uuid) from public, anon;
grant execute on function public.create_exchange_request(text, numeric, uuid) to authenticated;

create or replace function public.update_exchange_request_status(
	p_request_id uuid,
	p_status text,
	p_internal_note text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_actor_id uuid := auth.uid();
	v_request public.exchange_requests%rowtype;
	v_next_status text;
	v_deposit_status text;
	v_payout_status text;
	v_updated_rows integer;
begin
	if v_actor_id is null or not public.is_super_admin() then
		raise exception 'Only an active Super Admin can update exchange requests.';
	end if;
	if p_internal_note is not null and length(btrim(p_internal_note)) > 4000 then
		raise exception 'Internal notes must be 4,000 characters or fewer.';
	end if;

	select * into v_request
	from public.exchange_requests
	where id = p_request_id
	for update;
	if not found then
		raise exception 'Exchange request not found.';
	end if;

	v_next_status := p_status;
	if not (
		(v_request.status = 'proof_submitted' and p_status in ('deposit_verification_pending', 'rejected'))
		or (v_request.status = 'deposit_verification_pending' and p_status in ('deposit_verified', 'rejected'))
		or (v_request.status = 'deposit_verified' and p_status = 'payout_processing')
		or (v_request.status = 'payout_processing' and p_status = 'payout_sent')
	) then
		raise exception 'This status transition is not permitted.';
	end if;

	v_deposit_status := v_request.deposit_verification_status;
	v_payout_status := v_request.payout_status;
	if p_status = 'deposit_verified' then
		v_deposit_status := 'verified';
	elsif p_status = 'rejected' then
		v_deposit_status := 'rejected';
	elsif p_status = 'payout_processing' then
		v_payout_status := 'processing';
	elsif p_status = 'payout_sent' then
		v_payout_status := 'sent';
		update public.exchange_categories
		set available_funds_inr = available_funds_inr - v_request.inr_amount,
			reserved_funds_inr = reserved_funds_inr - v_request.inr_amount,
			updated_at = clock_timestamp()
		where id = v_request.category_id
			and reserved_funds_inr >= v_request.inr_amount
			and available_funds_inr >= v_request.inr_amount;
		get diagnostics v_updated_rows = row_count;
		if v_updated_rows <> 1 then
			raise exception 'The fund reservation is no longer valid; the payout status was not changed.';
		end if;
	end if;

	update public.exchange_requests
	set status = v_next_status,
		deposit_verification_status = v_deposit_status,
		payout_status = v_payout_status,
		updated_at = clock_timestamp()
	where id = p_request_id;

	insert into public.exchange_request_status_history(request_id, status_before, status_after, changed_by)
	values (p_request_id, v_request.status, v_next_status, v_actor_id);

	if p_internal_note is not null and length(btrim(p_internal_note)) > 0 then
		insert into public.exchange_admin_notes(request_id, note, created_by)
		values (p_request_id, btrim(p_internal_note), v_actor_id);
	end if;

	if p_status = 'rejected' then
		update public.exchange_categories
		set reserved_funds_inr = reserved_funds_inr - v_request.inr_amount,
			updated_at = clock_timestamp()
		where id = v_request.category_id
			and reserved_funds_inr >= v_request.inr_amount;
		get diagnostics v_updated_rows = row_count;
		if v_updated_rows <> 1 then
			raise exception 'The fund reservation could not be released; the request status was not changed.';
		end if;
	end if;
end;
$$;
revoke all on function public.update_exchange_request_status(uuid, text, text) from public, anon;
grant execute on function public.update_exchange_request_status(uuid, text, text) to authenticated;

create or replace function public.acknowledge_exchange_payout(p_request_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user_id uuid := auth.uid();
	v_request public.exchange_requests%rowtype;
begin
	if v_user_id is null or not public.is_active_regular_user() then
		raise exception 'Only active regular users can acknowledge an exchange payout.';
	end if;
	select * into v_request
	from public.exchange_requests
	where id = p_request_id and user_id = v_user_id
	for update;
	if not found or v_request.status <> 'payout_sent' or v_request.payout_status <> 'sent' then
		raise exception 'You can acknowledge receipt only after the payout is marked as sent.';
	end if;
	update public.exchange_requests
	set status = 'completed', payout_status = 'acknowledged', updated_at = clock_timestamp()
	where id = p_request_id;
	insert into public.exchange_request_status_history(request_id, status_before, status_after, changed_by)
	values (p_request_id, v_request.status, 'completed', v_user_id);
end;
$$;
revoke all on function public.acknowledge_exchange_payout(uuid) from public, anon;
grant execute on function public.acknowledge_exchange_payout(uuid) to authenticated;

commit;
