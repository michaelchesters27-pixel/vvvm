create extension if not exists pgcrypto;

create table if not exists eurusd_smart_money_scans (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  symbol text not null default 'EUR/USD',
  price numeric,
  verdict text,
  confidence int,
  market_state text,
  bull_score int,
  bear_score int,
  explanation text,
  m5_bos_level numeric,
  m5_choch_level numeric,
  invalidation_level numeric,
  pdh numeric,
  pdl numeric,
  buy_side_liquidity numeric,
  sell_side_liquidity numeric,
  raw jsonb
);

alter table eurusd_smart_money_scans add column if not exists institutional_confidence int;
alter table eurusd_smart_money_scans add column if not exists mtf_bias text;
alter table eurusd_smart_money_scans add column if not exists timeframe_agreement jsonb;
alter table eurusd_smart_money_scans add column if not exists liquidity_sweep jsonb;
alter table eurusd_smart_money_scans add column if not exists sweep_direction text;
alter table eurusd_smart_money_scans add column if not exists sweep_level numeric;
alter table eurusd_smart_money_scans add column if not exists smart_money_narrative text;
alter table eurusd_smart_money_scans add column if not exists smart_money_targets jsonb;
alter table eurusd_smart_money_scans add column if not exists target_level numeric;
alter table eurusd_smart_money_scans add column if not exists target_reason text;

create table if not exists eurusd_smart_money_zones (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid references eurusd_smart_money_scans(id) on delete cascade,
  created_at timestamptz not null default now(),
  type text not null check (type in ('demand','supply')),
  low numeric not null,
  high numeric not null,
  score int not null,
  reactions int default 0,
  timeframe text,
  status text default 'active',
  reason text
);

alter table eurusd_smart_money_zones add column if not exists zone_fingerprint text;
alter table eurusd_smart_money_zones add column if not exists successful_reactions int default 0;
alter table eurusd_smart_money_zones add column if not exists failed_breaks int default 0;
alter table eurusd_smart_money_zones add column if not exists max_favourable_move numeric default 0;
alter table eurusd_smart_money_zones add column if not exists distance_from_price numeric;
alter table eurusd_smart_money_zones add column if not exists freshness_score int default 0;
alter table eurusd_smart_money_zones add column if not exists displacement_score int default 0;
alter table eurusd_smart_money_zones add column if not exists mtf_alignment_score int default 0;
alter table eurusd_smart_money_zones add column if not exists historical_score int default 0;
alter table eurusd_smart_money_zones add column if not exists sweep_link boolean default false;
alter table eurusd_smart_money_zones add column if not exists performance jsonb;

create table if not exists eurusd_smart_money_zone_performance (
  id uuid primary key default gen_random_uuid(),
  zone_fingerprint text not null unique,
  symbol text not null default 'EUR/USD',
  type text not null check (type in ('demand','supply')),
  timeframe text,
  low numeric not null,
  high numeric not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  times_seen int not null default 1,
  touches int not null default 0,
  successful_reactions int not null default 0,
  failed_breaks int not null default 0,
  max_favourable_move numeric not null default 0,
  last_score int,
  last_status text,
  last_reason text
);

create index if not exists eurusd_smm_scans_created_idx on eurusd_smart_money_scans(created_at desc);
create index if not exists eurusd_smm_zones_scan_score_idx on eurusd_smart_money_zones(scan_id, score desc);
create index if not exists eurusd_smm_zone_perf_seen_idx on eurusd_smart_money_zone_performance(last_seen_at desc);

create table if not exists eurusd_smart_money_trading_zones (
  type text primary key check (type in ('demand','supply')),
  symbol text not null default 'EUR/USD',
  low numeric not null,
  high numeric not null,
  score int,
  timeframe text,
  zone_fingerprint text,
  status text not null default 'active',
  lock_status text not null default 'locked',
  locked_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  broken_at timestamptz,
  used_at timestamptz,
  last_scan_id uuid references eurusd_smart_money_scans(id) on delete set null,
  selected_at_price numeric,
  reason text,
  lock_reason text,
  metadata jsonb
);

create index if not exists eurusd_smm_trading_zones_updated_idx on eurusd_smart_money_trading_zones(updated_at desc);


alter table eurusd_smart_money_scans enable row level security;
alter table eurusd_smart_money_zones enable row level security;
alter table eurusd_smart_money_zone_performance enable row level security;
alter table eurusd_smart_money_trading_zones enable row level security;

drop policy if exists "public read scans" on eurusd_smart_money_scans;
drop policy if exists "public read zones" on eurusd_smart_money_zones;
drop policy if exists "public read zone performance" on eurusd_smart_money_zone_performance;
drop policy if exists "public read trading zones" on eurusd_smart_money_trading_zones;

create policy "public read scans" on eurusd_smart_money_scans for select using (true);
create policy "public read zones" on eurusd_smart_money_zones for select using (true);
create policy "public read zone performance" on eurusd_smart_money_zone_performance for select using (true);
create policy "public read trading zones" on eurusd_smart_money_trading_zones for select using (true);

grant usage on schema public to anon, authenticated;
grant select on eurusd_smart_money_scans to anon, authenticated;
grant select on eurusd_smart_money_zones to anon, authenticated;
grant select on eurusd_smart_money_zone_performance to anon, authenticated;
grant select on eurusd_smart_money_trading_zones to anon, authenticated;


-- Master read-only chart mirror. The scheduled scanner writes this once;
-- customer charts read it back so customers do not hit Twelve Data directly.
create table if not exists eurusd_smart_money_chart_state (
  symbol text primary key default 'EUR/USD',
  updated_at timestamptz not null default now(),
  scan_id uuid references eurusd_smart_money_scans(id) on delete set null,
  timeframe text not null default 'M5',
  price numeric,
  candles jsonb not null default '[]'::jsonb,
  latest_candle jsonb,
  source text not null default 'scanner_mirror',
  metadata jsonb
);

alter table eurusd_smart_money_chart_state enable row level security;
drop policy if exists "public read chart state" on eurusd_smart_money_chart_state;
create policy "public read chart state" on eurusd_smart_money_chart_state for select using (true);
grant select on eurusd_smart_money_chart_state to anon, authenticated;

