create table if not exists requests (
  id integer primary key autoincrement,
  ts integer not null, tenant text not null, tier text, model text, cache text,
  route_reasons text, prompt_tokens integer, completion_tokens integer,
  cost_usd real, baseline_usd real, saved_usd real, latency_ms integer, status integer
);
create index if not exists requests_tenant_ts on requests (tenant, ts);
