-- 0008: search by meaning (step 8, book lessons 19.13 to 19.16).
--
-- pgvector stores embeddings IN the same database, the same tables style and
-- the same row-level security as the business data: no separate vector store,
-- so a passage can never be read outside its company.
--
--   policy_documents  one row per policy document of a company (discounts,
--                     returns, credit terms). Replacing a document bumps its
--                     version and replaces all its passages in one transaction.
--   policy_passages   ONE RULE PER ROW: the document, the rule's line number,
--                     its text and its embedding. The line number is what the
--                     search cites, so a person can check the answer.
--   products.description_embedding
--                     the embedding of each product's description, for
--                     find_products ("something for keeping vaccines cold").
--
-- vector(1024): the column must match the model. bge-m3 on Workers AI makes
-- 1,024 numbers; embed() refuses anything else.

create extension if not exists vector;

create table policy_documents (
  org_id      text   not null,
  document_id bigint generated always as identity,
  slug        text   not null check (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text   not null check (length(title) between 1 and 200),
  version     int    not null default 1 check (version >= 1),
  updated_at  timestamptz not null default now(),
  updated_by  text,
  primary key (org_id, document_id),
  unique (org_id, slug)
);

create table policy_passages (
  org_id      text    not null,
  document_id bigint  not null,
  line        int     not null check (line between 1 and 500),
  content     text    not null check (length(content) between 1 and 1000),
  embedding   vector(1024) not null,
  primary key (org_id, document_id, line),
  foreign key (org_id, document_id) references policy_documents (org_id, document_id) on delete cascade
);

alter table products add column description_embedding vector(1024);

-- HNSW finds near neighbours fast on big tables (approximate). At a few dozen
-- passages per company Postgres scans instead (see NOTES.md for EXPLAIN); the
-- index starts to matter at tens of thousands of rows. Cosine ops, because
-- the search orders by cosine distance (<=>).
create index policy_passages_embedding_hnsw on policy_passages using hnsw (embedding vector_cosine_ops);
create index products_description_embedding_hnsw on products using hnsw (description_embedding vector_cosine_ops);

grant select, insert, update, delete on policy_documents, policy_passages to stockroom_app;
revoke truncate on policy_documents, policy_passages from current_user;

do $$
declare t text;
begin
  foreach t in array array['public.policy_documents', 'public.policy_passages']
  loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format(
      'create policy tenant_isolation on %s
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;
