-- Run once in the Supabase SQL Editor to enable pgvector and create the Drive RAG store.

create extension if not exists vector;

create table if not exists rag_chunks (
  id bigserial primary key,
  namespace_hash text not null,
  doc_id text not null,
  source_name text not null,
  chunk_index int not null,
  content text not null,
  embedding vector(768) not null,
  created_at timestamptz default now()
);

create index if not exists rag_chunks_ns_idx on rag_chunks (namespace_hash, doc_id);

create or replace function match_rag_chunks (
  p_namespace text,
  query_embedding vector(768),
  match_count int default 3
) returns table (
  doc_id text,
  source_name text,
  chunk_index int,
  content text,
  similarity float
) language sql stable as $$
  select doc_id, source_name, chunk_index, content,
         1 - (embedding <=> query_embedding) as similarity
  from rag_chunks
  where namespace_hash = p_namespace
  order by embedding <=> query_embedding
  limit match_count;
$$;
