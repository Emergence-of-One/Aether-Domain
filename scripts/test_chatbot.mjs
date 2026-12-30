import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import {
  embedText,
  saveDocChunks,
  searchChunks,
  deleteDocChunks,
  listIndexedDocuments,
  deleteIndexedDocument
} from '../server/rag-chatbot.js';

const BASE_URL = 'http://127.0.0.1:3000';
const SESSION_A = `e2e-chatbot-a-${Date.now()}`;
const SESSION_B = `e2e-chatbot-b-${Date.now()}`;

const results = [];

function assert(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS: ${name}`);
    results.push({ name, pass: true });
  } else {
    console.error(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    results.push({ name, pass: false, detail });
  }
}

async function api(route, { method = 'GET', headers = {}, body = null } = {}) {
  const res = await fetch(`${BASE_URL}${route}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function main() {
  console.log('=== Drive RAG Chatbot End-to-End Test ===\n');

  // 1. Frontend HTML & main bundle
  const rootRes = await api('/');
  assert('GET / serves 200 HTML with <app-root>', rootRes.status === 200 && rootRes.text.includes('<app-root>'));

  const scriptMatch = rootRes.text.match(/src="(main-[^"]+\.js)"/);
  assert('HTML references built Angular main bundle', Boolean(scriptMatch));
  if (scriptMatch) {
    const jsRes = await api(`/${scriptMatch[1]}`);
    assert(
      'Angular main bundle loads with 200 and includes Drive Chatbot UI & Persona switcher',
      jsRes.status === 200 &&
        jsRes.text.includes('Aetherium Drive RAG Chatbot') &&
        jsRes.text.includes('Systems Architect') &&
        jsRes.text.includes('Archivist (Scribe)'),
      `status=${jsRes.status}`
    );
  }

  // 2. Drive Auth Guards
  const driveFoldersNoAuth = await api('/api/drive/folders');
  assert('GET /api/drive/folders without token returns 401', driveFoldersNoAuth.status === 401);

  const driveDocsNoAuth = await api('/api/drive/docs');
  assert('GET /api/drive/docs without token returns 401', driveDocsNoAuth.status === 401);

  const driveBadToken = await api('/api/drive/folders', {
    headers: { Authorization: 'Bearer invalid-token-xyz' }
  });
  assert('GET /api/drive/folders with invalid Bearer token returns 401', driveBadToken.status === 401);

  const ingestDriveNoAuth = await api('/api/chat/ingest', {
    method: 'POST',
    body: { folderId: '1AbCdEfGhIjKlMnOp' }
  });
  assert('POST /api/chat/ingest with folderId without Drive token returns 401', ingestDriveNoAuth.status === 401);

  // 3. Multi-chunk Document Ingestion (size=800, overlap=100 => 2+ chunks for >950 chars)
  const longDocument = [
    'Aetherium Knowledge Architecture Overview.',
    'The primary ingestion pipeline splits Google Docs into overlapping 800-character chunks with a 100-character overlap window.',
    'Each chunk is converted into a dense vector using the Gemini embedding model and stored in the user-isolated RAG index.',
    'When a user submits a question, the retrieval engine computes cosine similarity across every indexed chunk and selects the top 3 matches.',
    'Novelty scoring is computed as 1.0 minus the highest cosine similarity score. A novelty score strictly below 0.400 classifies the query as High Emergence.',
    'Project Codename: Lumina-Beacon. Primary Telemetry Port: 3000. Designated Lead Architect: Dr. Elena Vance.',
    'Security rules mandate that Google OAuth tokens remain strictly in browser memory and are never persisted to localStorage or sessionStorage.',
    'Additional operational note: scheduled re-indexing runs automatically whenever a user selects a Drive folder and confirms ingestion from the sidebar.'
  ].join(' ');

  const ingestRes = await api('/api/chat/ingest', {
    method: 'POST',
    headers: { 'X-Rag-Session': SESSION_A },
    body: {
      rawDocs: [{ title: 'Aetherium Architecture Spec', content: longDocument }]
    }
  });
  assert('POST /api/chat/ingest returns 200', ingestRes.status === 200, ingestRes.text);
  assert(
    'Multi-chunk splitting created >= 2 chunks',
    (ingestRes.json?.totalChunks ?? 0) >= 2,
    `totalChunks=${ingestRes.json?.totalChunks}`
  );
  const indexedDocId = ingestRes.json?.indexed?.[0]?.docId;
  assert('Indexed docId returned', typeof indexedDocId === 'string' && indexedDocId.startsWith('local_'));

  // 4. Document Listing & Session Isolation
  const listA = await api('/api/chat/documents', { headers: { 'X-Rag-Session': SESSION_A } });
  assert('GET /api/chat/documents returns 1 doc for Session A', listA.status === 200 && listA.json?.totalDocs === 1);

  const listB = await api('/api/chat/documents', { headers: { 'X-Rag-Session': SESSION_B } });
  assert('Session B cannot see Session A documents (isolation)', listB.status === 200 && listB.json?.totalDocs === 0);

  // 5. Grounded RAG Chat Turn 1
  const chat1 = await api('/api/chat', {
    method: 'POST',
    headers: { 'X-Rag-Session': SESSION_A },
    body: {
      message: 'What is the Project Codename and who is the Designated Lead Architect?',
      history: []
    }
  });
  assert('POST /api/chat Turn 1 returns 200', chat1.status === 200, chat1.text);
  assert(
    'Reply contains grounded facts (Lumina-Beacon & Elena Vance)',
    /lumina-beacon/i.test(chat1.json?.reply || '') && /elena vance/i.test(chat1.json?.reply || ''),
    `reply=${chat1.json?.reply}`
  );
  assert(
    'Sources includes Aetherium Architecture Spec',
    Array.isArray(chat1.json?.sources) && chat1.json.sources.includes('Aetherium Architecture Spec'),
    JSON.stringify(chat1.json?.sources)
  );
  assert(
    'Novelty score is numeric and < 0.400 (High Emergence match)',
    typeof chat1.json?.novelty_score === 'number' && chat1.json.novelty_score < 0.4,
    `novelty=${chat1.json?.novelty_score}`
  );
  assert(
    'Matches array includes snippet & similarity',
    Array.isArray(chat1.json?.matches) && chat1.json.matches.length > 0 && typeof chat1.json.matches[0].similarity === 'number'
  );

  // 6. Multi-turn Follow-up Chat Turn 2
  const history = [
    { role: 'user', parts: [{ text: 'What is the Project Codename and who is the Designated Lead Architect?' }] },
    { role: 'model', parts: [{ text: chat1.json?.reply || '' }] }
  ];
  const chat2 = await api('/api/chat', {
    method: 'POST',
    headers: { 'X-Rag-Session': SESSION_A },
    body: {
      message: 'And what threshold defines High Emergence in novelty scoring?',
      history
    }
  });
  assert('POST /api/chat Turn 2 (multi-turn history) returns 200', chat2.status === 200, chat2.text);
  assert(
    'Turn 2 reply references 0.4 / 0.400 threshold from context',
    /0\.4/.test(chat2.json?.reply || ''),
    `reply=${chat2.json?.reply}`
  );

  // 7. Persona Switcher Check ('scribe' preset + untrusted fallback)
  const chatScribe = await api('/api/chat', {
    method: 'POST',
    headers: { 'X-Rag-Session': SESSION_A },
    body: {
      message: 'Summarize the chunk size and overlap window.',
      history: [],
      personaId: 'scribe'
    }
  });
  assert('POST /api/chat with personaId "scribe" returns 200', chatScribe.status === 200, chatScribe.text);
  assert(
    'Response echoes persona_id "scribe" and cites chunk facts (800 & 100)',
    chatScribe.json?.persona_id === 'scribe' &&
      /800/.test(chatScribe.json?.reply || '') &&
      /100/.test(chatScribe.json?.reply || ''),
    `persona_id=${chatScribe.json?.persona_id}, reply=${chatScribe.json?.reply}`
  );

  // 8. Out-of-Corpus Grounding Check + Invalid Persona Fallback ("I don't know.")
  const chatOoc = await api('/api/chat', {
    method: 'POST',
    headers: { 'X-Rag-Session': SESSION_A },
    body: {
      message: 'What is the secret recipe for Belgian chocolate waffles?',
      history: [],
      personaId: 'constructor'
    }
  });
  assert('Out-of-corpus query returns 200', chatOoc.status === 200, chatOoc.text);
  assert(
    'Invalid personaId safely resolves to "default"',
    chatOoc.json?.persona_id === 'default',
    `persona_id=${chatOoc.json?.persona_id}`
  );
  assert(
    'Out-of-corpus query enforces "I don\'t know"',
    /don't know|do not know/i.test(chatOoc.json?.reply || ''),
    `reply=${chatOoc.json?.reply}`
  );
  assert(
    'Out-of-corpus novelty_score is higher than grounded query novelty_score',
    (chatOoc.json?.novelty_score ?? 0) > (chat1.json?.novelty_score ?? 1),
    `ooc=${chatOoc.json?.novelty_score} vs grounded=${chat1.json?.novelty_score}`
  );

  // 8. Delete Document & Verify Clean State
  const delRes = await api(`/api/chat/documents/${encodeURIComponent(indexedDocId)}`, {
    method: 'DELETE',
    headers: { 'X-Rag-Session': SESSION_A }
  });
  assert('DELETE /api/chat/documents/:docId succeeds', delRes.status === 200 && delRes.json?.deleted === true && delRes.json?.totalChunks === 0);

  // 9. Clean up local .rag_index artifacts created by test
  const ragDir = path.resolve(process.cwd(), '.rag_index');
  if (fs.existsSync(ragDir)) {
    fs.rmSync(ragDir, { recursive: true, force: true });
  }

  // 10. Verify 768-dim embeddings & Supabase pgvector REST/RPC adapter via ephemeral PostgREST stub
  if (process.env.GEMINI_API_KEY) {
    const ai = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
    });
    const vec768 = await embedText(ai, 'Verify 768-dimensional embedding output.');
    assert(
      'embedText outputs exact 768-dimension vector matching vector(768)',
      Array.isArray(vec768) && vec768.length === 768,
      `length=${vec768?.length}`
    );
  }

  const fakeRows = [];
  let nextRowId = 1;
  const mockSupabaseServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;

    const send = (code, payload) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (reqUrl.pathname === '/rest/v1/rag_chunks') {
      const nsFilter = reqUrl.searchParams.get('namespace_hash')?.replace(/^eq\./, '') || '';
      const docFilter = reqUrl.searchParams.get('doc_id')?.replace(/^eq\./, '') || '';
      if (req.method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        for (const item of items) {
          fakeRows.push({ id: nextRowId++, created_at: new Date().toISOString(), ...item });
        }
        return send(201, items);
      }
      if (req.method === 'DELETE') {
        const removed = [];
        for (let i = fakeRows.length - 1; i >= 0; i--) {
          const row = fakeRows[i];
          if ((!nsFilter || row.namespace_hash === nsFilter) && (!docFilter || row.doc_id === docFilter)) {
            removed.push(row);
            fakeRows.splice(i, 1);
          }
        }
        return send(200, removed);
      }
      if (req.method === 'GET') {
        const matched = fakeRows.filter((row) => !nsFilter || row.namespace_hash === nsFilter);
        return send(200, matched);
      }
    }

    if (reqUrl.pathname === '/rest/v1/rpc/match_rag_chunks' && req.method === 'POST') {
      const ns = body?.p_namespace;
      const qVec = body?.query_embedding || [];
      const limit = Number(body?.match_count || 3);
      const cosine = (a, b) => {
        let dot = 0, na = 0, nb = 0;
        for (let i = 0; i < a.length && i < b.length; i++) {
          dot += a[i] * b[i];
          na += a[i] * a[i];
          nb += b[i] * b[i];
        }
        return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
      };
      const matched = fakeRows
        .filter((r) => r.namespace_hash === ns)
        .map((r) => ({
          doc_id: r.doc_id,
          source_name: r.source_name,
          chunk_index: r.chunk_index,
          content: r.content,
          similarity: cosine(r.embedding, qVec)
        }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, limit);
      return send(200, matched);
    }

    return send(404, { message: 'Not found' });
  });

  await new Promise((resolve) => mockSupabaseServer.listen(0, '127.0.0.1', resolve));
  const { port: supabaseTestPort } = mockSupabaseServer.address();
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = `http://127.0.0.1:${supabaseTestPort}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';

  try {
    const unitVecA = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    const unitVecB = Array.from({ length: 768 }, (_, i) => (i === 1 ? 1 : 0));
    await saveDocChunks('ns_alpha', 'drive_doc123', 'Drive Spec', [
      { content: 'Alpha vector chunk', embedding: unitVecA },
      { content: 'Beta vector chunk', embedding: unitVecB }
    ]);
    assert('saveDocChunks inserts 2 rows into rag_chunks', fakeRows.length === 2);

    // Replace existing doc chunks cleanly
    await saveDocChunks('ns_alpha', 'drive_doc123', 'Drive Spec', [
      { content: 'Updated alpha chunk', embedding: unitVecA }
    ]);
    assert('saveDocChunks replaces prior chunks for same (namespace_hash, doc_id)', fakeRows.length === 1);

    const hits = await searchChunks('ns_alpha', unitVecA, 3);
    assert(
      'searchChunks invokes match_rag_chunks RPC and returns closest chunk',
      hits.length === 1 && hits[0].doc_id === 'drive_doc123' && hits[0].similarity > 0.99,
      JSON.stringify(hits)
    );

    const isolatedHits = await searchChunks('ns_other', unitVecA, 3);
    assert('searchChunks enforces namespace_hash isolation', isolatedHits.length === 0);

    const reqAlpha = { headers: { 'x-rag-session': 'supabase_session_01' } };
    // Direct test of listIndexedDocuments / deleteIndexedDocument via Supabase path
    const listedEmpty = await listIndexedDocuments(reqAlpha);
    assert('listIndexedDocuments queries Supabase cleanly when empty', listedEmpty.totalDocs === 0);

    const deletedOk = await deleteDocChunks('ns_alpha', 'drive_doc123');
    assert('deleteDocChunks removes document chunks and returns true', deletedOk === true && fakeRows.length === 0);

    const delMissing = await deleteIndexedDocument(reqAlpha, 'nonexistent_doc');
    assert('deleteIndexedDocument via Supabase handles missing doc cleanly', delMissing.deleted === false);
  } finally {
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    await new Promise((resolve) => mockSupabaseServer.close(resolve));
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('E2E Test Error:', err);
  process.exit(1);
});
