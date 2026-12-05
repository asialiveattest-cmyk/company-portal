begin;

create table if not exists public.exchange_categories (
	id text primary key check (id in ('cdm_deposit', 'gaming', 'stock', 'scam')),
	name text not null unique,
	usdt_inr_rate numeric(18, 6) not null default 0 check (usdt_inr_rate >= 0),
	available_funds_inr numeric(18, 2) not null default 0 check (available_funds_inr >= 0),
	reserved_funds_inr numeric(18, 2) not null default 0 check (reserved_funds_inr >= 0),
	enabled boolean not null default false,
	review_only boolean not null default false,
	updated_by uuid references public.profiles(id) on delete set null,
	updated_at timestamptz not null default now(),
	constraint exchange_categories_reservation_check
		check (reserved_funds_inr <= available_funds_inr)
);

insert into public.exchange_categories(id, name, review_only)
values
	('cdm_deposit', 'CDM Deposit', false),
	('gaming', 'Gaming', false),
	('stock', 'Stock', false),
	('scam', 'Scam', true)
on conflict (id) do nothing;

create table if not exists public.exchange_deposit_settings (
	id integer primary key default 1 check (id = 1),
	deposit_address text,
	deposit_network text not null default 'TRC20'
		check (deposit_network in ('TRC20', 'ERC20', 'BEP20')),
	deposit_qr_path text,
	payment_instructions text not null default '',
	payout_instructions text not null default '',
	allow_mqr boolean not null default true,
	allow_bank_account boolean not null default true,
	updated_by uuid references public.profiles(id) on delete set null,
	updated_at timestamptz not null default now(),
	constraint exchange_deposit_address_length check (
		deposit_address is null or length(btrim(deposit_address)) between 1 and 256
	),
	constraint exchange_deposit_qr_path_check check (
		deposit_qr_path is null or deposit_qr_path ~ '^settings/deposit-qr/[0-9a-f-]{36}$'
	),
	constraint exchange_instructions_length_check check (
		length(payment_instructions) <= 4000 and length(payout_instructions) <= 4000
	)
);

insert into public.exchange_deposit_settings(id) values (1)
on conflict (id) do nothing;

create table if not exists public.exchange_payment_methods (
	id uuid primary key default gen_random_uuid(),
	user_id uuid not null references public.profiles(id) on delete cascade,
	method_type text not null check (method_type in ('mqr', 'bank_account')),
	mqr_path text,
	bank_name text,
	account_holder_name text,
	ifsc_code text,
	account_number text,
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now(),
	constraint exchange_payment_method_details_check check (
		(
			method_type = 'mqr'
			and mqr_path is not null
			and mqr_path ~ ('^users/' || user_id::text || '/payment-methods/[0-9a-f-]{36}$')
			and bank_name is null
			and account_holder_name is null
			and ifsc_code is null
			and account_number is null
		)
		or
		(
			method_type = 'bank_account'
			and mqr_path is null
			and bank_name is not null
			and length(btrim(bank_name)) between 2 and 120
			and account_holder_name is not null
			and length(btrim(account_holder_name)) between 2 and 120
			and ifsc_code is not null
			and ifsc_code ~* '^[A-Z]{4}0[A-Z0-9]{6}$'
			and account_number is not null
			and account_number ~ '^[A-Za-z0-9/-]{4,34}$'
		)
	)
);

create index if not exists exchange_payment_methods_user_created_idx
	on public.exchange_payment_methods(user_id, created_at desc);

create table if not exists public.exchange_requests (
	id uuid primary key default gen_random_uuid(),
	user_id uuid not null references public.profiles(id) on delete cascade,
	category_id text not null references public.exchange_categories(id),
	usdt_amount numeric(18, 6) not null check (usdt_amount > 0),
	inr_amount numeric(18, 2) not null check (inr_amount > 0),
	rate_snapshot numeric(18, 6) not null check (rate_snapshot > 0),
	payment_method_id uuid references public.exchange_payment_methods(id) on delete set null,
	payment_method_type text not null check (payment_method_type in ('mqr', 'bank_account')),
	payment_method_snapshot jsonb not null,
	deposit_network text,
	deposit_address_snapshot text,
	deposit_qr_path_snapshot text,
	payment_instructions_snapshot text,
	proof_path text,
	status text not null default 'awaiting_deposit' check (status in (
		'awaiting_deposit',
		'proof_submitted',
		'deposit_verification_pending',
		'deposit_verified',
		'payout_processing',
		'payout_sent',
		'completed',
		'rejected',
		'cancelled'
	)),
	deposit_verification_status text not null default 'pending'
		check (deposit_verification_status in ('pending', 'verified', 'rejected')),
	payout_status text not null default 'not_started'
		check (payout_status in ('not_started', 'processing', 'sent', 'acknowledged')),
	proof_submitted_at timestamptz,
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now(),
	constraint exchange_request_proof_path_check check (
		proof_path is null or proof_path ~ ('^users/' || user_id::text || '/proofs/[0-9a-f-]{36}$')
	),
	constraint exchange_request_proof_time_check check (
		(proof_path is null and proof_submitted_at is null)
		or (proof_path is not null and proof_submitted_at is not null)
	)
);

create index if not exists exchange_requests_user_created_idx
	on public.exchange_requests(user_id, created_at desc);
create index if not exists exchange_requests_status_created_idx
	on public.exchange_requests(status, created_at desc);
create index if not exists exchange_requests_category_created_idx
	on public.exchange_requests(category_id, created_at desc);

create table if not exists public.exchange_request_status_history (
	id bigint generated always as identity primary key,
	request_id uuid not null references public.exchange_requests(id) on delete cascade,
	status_before text,
	status_after text not null,
	changed_by uuid references public.profiles(id) on delete set null,
	created_at timestamptz not null default now()
);

create index if not exists exchange_request_history_request_created_idx
	on public.exchange_request_status_history(request_id, created_at);

create table if not exists public.exchange_admin_notes (
	id bigint generated always as identity primary key,
	request_id uuid not null references public.exchange_requests(id) on delete cascade,
	note text not null check (length(btrim(note)) between 1 and 4000),
	created_by uuid not null references public.profiles(id),
	created_at timestamptz not null default now()
);

create index if not exists exchange_admin_notes_request_created_idx
	on public.exchange_admin_notes(request_id, created_at desc);

alter table public.exchange_categories enable row level security;
alter table public.exchange_deposit_settings enable row level security;
alter table public.exchange_payment_methods enable row level security;
alter table public.exchange_requests enable row level security;
alter table public.exchange_request_status_history enable row level security;
alter table public.exchange_admin_notes enable row level security;
revoke all on public.exchange_categories, public.exchange_deposit_settings,
	public.exchange_payment_methods, public.exchange_requests,
	public.exchange_request_status_history, public.exchange_admin_notes
	from public, anon, authenticated;

grant select on public.exchange_categories, public.exchange_deposit_settings,
	public.exchange_payment_methods, public.exchange_requests,
	public.exchange_request_status_history
	to authenticated;
grant insert, update, delete on public.exchange_categories,
	public.exchange_deposit_settings to authenticated;
grant insert, update, delete on public.exchange_payment_methods to authenticated;
grant select, insert on public.exchange_admin_notes to authenticated;
grant usage, select on sequence public.exchange_admin_notes_id_seq to authenticated;
grant usage, select on sequence public.exchange_request_status_history_id_seq to authenticated;

create policy "active users read exchange categories"
	on public.exchange_categories for select to authenticated
	using (public.is_active_user());
create policy "super admins manage exchange categories"
	on public.exchange_categories for all to authenticated
	using (public.is_super_admin()) with check (public.is_super_admin());

create policy "active users read exchange deposit settings"
	on public.exchange_deposit_settings for select to authenticated
	using (public.is_active_user());
create policy "super admins manage exchange deposit settings"
	on public.exchange_deposit_settings for all to authenticated
	using (public.is_super_admin()) with check (public.is_super_admin());

create policy "users and super admins read exchange payment methods"
	on public.exchange_payment_methods for select to authenticated
	using (
		(user_id = auth.uid() and public.is_active_regular_user())
		or public.is_super_admin()
	);
create policy "active users insert own exchange payment methods"
	on public.exchange_payment_methods for insert to authenticated
	with check (user_id = auth.uid() and public.is_active_regular_user());
create policy "active users update own exchange payment methods"
	on public.exchange_payment_methods for update to authenticated
	using (user_id = auth.uid() and public.is_active_regular_user())
	with check (user_id = auth.uid() and public.is_active_regular_user());
create policy "active users delete own exchange payment methods"
	on public.exchange_payment_methods for delete to authenticated
	using (user_id = auth.uid() and public.is_active_regular_user());

create policy "users and super admins read exchange requests"
	on public.exchange_requests for select to authenticated
	using (
		(user_id = auth.uid() and public.is_active_regular_user())
		or public.is_super_admin()
	);

create policy "users and super admins read exchange request history"
	on public.exchange_request_status_history for select to authenticated
	using (
		public.is_super_admin()
		or exists (
			select 1 from public.exchange_requests request
			where request.id = request_id
				and request.user_id = auth.uid()
				and public.is_active_regular_user()
		)
	);

create policy "super admins read exchange internal notes"
	on public.exchange_admin_notes for select to authenticated
	using (public.is_super_admin());
create policy "super admins add exchange internal notes"
	on public.exchange_admin_notes for insert to authenticated
	with check (public.is_super_admin() and created_by = auth.uid());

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
	if not found or not v_category.enabled or v_category.review_only or v_category.id = 'scam' then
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

create or replace function public.submit_exchange_payment_proof(
	p_request_id uuid,
	p_proof_path text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user_id uuid := auth.uid();
	v_request public.exchange_requests%rowtype;
	v_settings public.exchange_deposit_settings%rowtype;
begin
	if v_user_id is null or not public.is_active_regular_user() then
		raise exception 'Only active regular users can submit exchange payment proof.';
	end if;
	select * into v_request
	from public.exchange_requests
	where id = p_request_id and user_id = v_user_id
	for update;
	if not found or v_request.status <> 'awaiting_deposit' then
		raise exception 'This request is not waiting for a payment proof.';
	end if;
	if p_proof_path is null or p_proof_path !~ (
		'^users/' || v_user_id::text || '/proofs/[0-9a-f-]{36}$'
	) then
		raise exception 'The payment screenshot path is invalid.';
	end if;
	if not exists (
		select 1 from storage.objects
		where bucket_id = 'exchange-private' and name = p_proof_path
	) then
		raise exception 'The payment screenshot was not uploaded.';
	end if;

	select * into v_settings from public.exchange_deposit_settings where id = 1;
	if not found or v_settings.deposit_address is null then
		raise exception 'The USDT deposit details are not configured.';
	end if;

	update public.exchange_requests
	set proof_path = p_proof_path,
		proof_submitted_at = clock_timestamp(),
		deposit_network = v_settings.deposit_network,
		deposit_address_snapshot = v_settings.deposit_address,
		deposit_qr_path_snapshot = v_settings.deposit_qr_path,
		payment_instructions_snapshot = v_settings.payment_instructions,
		status = 'proof_submitted',
		updated_at = clock_timestamp()
	where id = p_request_id;

	insert into public.exchange_request_status_history(request_id, status_before, status_after, changed_by)
	values (p_request_id, v_request.status, 'proof_submitted', v_user_id);
end;
$$;
revoke all on function public.submit_exchange_payment_proof(uuid, text) from public, anon;
grant execute on function public.submit_exchange_payment_proof(uuid, text) to authenticated;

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
		or (v_request.status = 'deposit_verified' and p_status in ('payout_processing', 'rejected'))
		or (v_request.status = 'payout_processing' and p_status in ('payout_sent', 'rejected'))
	) then
		raise exception 'This status transition is not permitted.';
	end if;

	v_deposit_status := v_request.deposit_verification_status;
	v_payout_status := v_request.payout_status;
	if p_status = 'deposit_verified' then
		v_deposit_status := 'verified';
	elsif p_status = 'rejected' and v_request.status in ('proof_submitted', 'deposit_verification_pending') then
		v_deposit_status := 'rejected';
	elsif p_status = 'payout_processing' then
		v_payout_status := 'processing';
	elsif p_status = 'payout_sent' then
		v_payout_status := 'sent';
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
		where id = v_request.category_id;
	end if;
end;
$$;
revoke all on function public.update_exchange_request_status(uuid, text, text) from public, anon;
grant execute on function public.update_exchange_request_status(uuid, text, text) to authenticated;

create or replace function public.cancel_exchange_request(p_request_id uuid)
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
		raise exception 'Only active regular users can cancel exchange requests.';
	end if;
	select * into v_request
	from public.exchange_requests
	where id = p_request_id and user_id = v_user_id
	for update;
	if not found or v_request.status <> 'awaiting_deposit' then
		raise exception 'Only requests awaiting a deposit can be cancelled.';
	end if;
	update public.exchange_requests
	set status = 'cancelled', updated_at = clock_timestamp()
	where id = p_request_id;
	update public.exchange_categories
	set reserved_funds_inr = reserved_funds_inr - v_request.inr_amount,
		updated_at = clock_timestamp()
	where id = v_request.category_id;
	insert into public.exchange_request_status_history(request_id, status_before, status_after, changed_by)
	values (p_request_id, v_request.status, 'cancelled', v_user_id);
end;
$$;
revoke all on function public.cancel_exchange_request(uuid) from public, anon;
grant execute on function public.cancel_exchange_request(uuid) to authenticated;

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
	update public.exchange_categories
	set available_funds_inr = available_funds_inr - v_request.inr_amount,
		reserved_funds_inr = reserved_funds_inr - v_request.inr_amount,
		updated_at = clock_timestamp()
	where id = v_request.category_id;
	insert into public.exchange_request_status_history(request_id, status_before, status_after, changed_by)
	values (p_request_id, v_request.status, 'completed', v_user_id);
end;
$$;
revoke all on function public.acknowledge_exchange_payout(uuid) from public, anon;
grant execute on function public.acknowledge_exchange_payout(uuid) to authenticated;

insert into storage.buckets(id, name, public)
values ('exchange-private', 'exchange-private', false)
on conflict (id) do update set public = false;

create policy "users upload own exchange files"
	on storage.objects for insert to authenticated
	with check (
		bucket_id = 'exchange-private'
		and (storage.foldername(name))[1] = 'users'
		and (storage.foldername(name))[2] = auth.uid()::text
		and public.is_active_regular_user()
	);
create policy "users and super admins read exchange files"
	on storage.objects for select to authenticated
	using (
		bucket_id = 'exchange-private'
		and (
			(
				(storage.foldername(name))[1] = 'users'
				and (storage.foldername(name))[2] = auth.uid()::text
				and public.is_active_regular_user()
			)
			or public.is_super_admin()
			or (
				(storage.foldername(name))[1] = 'settings'
				and exists (
					select 1 from public.exchange_deposit_settings settings
					where settings.id = 1 and settings.deposit_qr_path = storage.objects.name
				)
				and public.is_active_user()
			)
		)
	);
create policy "super admins upload exchange deposit qr"
	on storage.objects for insert to authenticated
	with check (
		bucket_id = 'exchange-private'
		and name ~ '^settings/deposit-qr/[0-9a-f-]{36}$'
		and public.is_super_admin()
	);

do $$
declare
	table_name text;
begin
	if exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime') then
		foreach table_name in array array[
			'exchange_categories',
			'exchange_deposit_settings',
			'exchange_requests',
			'exchange_request_status_history'
		]
		loop
			if not exists (
				select 1 from pg_catalog.pg_publication_tables
				where pubname = 'supabase_realtime'
					and schemaname = 'public'
					and tablename = table_name
			) then
				execute format('alter publication supabase_realtime add table public.%I', table_name);
			end if;
		end loop;
	end if;
end;
$$;

commit;
