import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import { createClient } from '@supabase/supabase-js';
import { resolveGeminiApiKey } from './agent-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.join(__dirname, '..');
const INDEX_DIR = path.resolve(ROOT_DIR, '.rag_index');

export const PERSONA_PRESETS = {
  default:
    "You are an Aetherium assistant. Answer using only the Knowledge Context. If the answer is not there, say 'I don't know.'",
  tutor:
    "You are a patient AI tutor. Explain concepts from the Knowledge Context in simple, step-by-step terms. If the answer is not there, say 'I don't know.'",
  architect:
    "You are a concise systems architect (Daystrom-style). Give structured, technical answers from the Knowledge Context. If the answer is not there, say 'I don't know.'",
  scribe:
    "You are a precise archivist (Scribe-style). Summarize facts and cite exact details from the Knowledge Context in bullet points. If the answer is not there, say 'I don't know.'"
};

export const CHATBOT_SYSTEM_INSTRUCTION = PERSONA_PRESETS.default;

const EMBEDDING_MODEL = 'gemini-embedding-2';
const EMBEDDING_DIMENSIONS = 768;
const CHAT_MODEL = 'gemini-4-hydrogen';
const DRIVE_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;
const SESSION_KEY_REGEX = /^[a-zA-Z0-9_-]{12,128}$/;

/** In-memory cache of per-namespace vector stores (used only when Supabase env vars are not set) */
const namespaceStores = new Map();

let cachedSupabase = null;
let cachedSupabaseSignature = '';

const SUPABASE_PLACEHOLDERS = new Set([
  '',
  'TODO',
  'YOUR_SUPABASE_URL',
  'YOUR_SUPABASE_SERVICE_ROLE_KEY',
  'undefined',
  'null'
]);

function stripWrappingQuotes(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeSupabaseUrl(raw) {
  let cleaned = stripWrappingQuotes(raw);
  if (!cleaned || SUPABASE_PLACEHOLDERS.has(cleaned)) return '';
  if (/^[a-z0-9-]+\.supabase\.co$/i.test(cleaned)) {
    cleaned = `https://${cleaned}`;
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

function normalizeSupabaseKey(raw) {
  const cleaned = stripWrappingQuotes(raw);
  if (!cleaned || SUPABASE_PLACEHOLDERS.has(cleaned) || cleaned.length < 16) return '';
  return cleaned;
}

export function isSupabaseConfigured() {
  return Boolean(
    normalizeSupabaseUrl(process.env.SUPABASE_URL) &&
      normalizeSupabaseKey(process.env.SUPABASE_SERVICE_ROLE_KEY)
  );
}

function wrapSupabaseError(error, fallbackMessage) {
  const rawMsg = error?.message || fallbackMessage;
  const err = new Error(rawMsg || fallbackMessage);
  err.statusCode = 502;
  return err;
}

export function getSupabase() {
  const rawUrl = stripWrappingQuotes(process.env.SUPABASE_URL);
  const serviceRoleKey = normalizeSupabaseKey(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!rawUrl || !serviceRoleKey) {
    const err = new Error(
      'Supabase is not configured. Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Settings > Secrets.'
    );
    err.statusCode = 500;
    throw err;
  }

  const normalizedUrl = normalizeSupabaseUrl(rawUrl);
  if (!normalizedUrl) {
    const err = new Error('Invalid SUPABASE_URL format. Expected an https://<project>.supabase.co URL.');
    err.statusCode = 500;
    throw err;
  }

  const signature = `${normalizedUrl}\n${serviceRoleKey}`;
  if (!cachedSupabase || cachedSupabaseSignature !== signature) {
    cachedSupabase = createClient(normalizedUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    });
    cachedSupabaseSignature = signature;
  }
  return cachedSupabase;
}

function getGenAiClient() {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    const err = new Error(
      'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.'
    );
    err.statusCode = 500;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

function hashNamespace(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex').slice(0, 32);
}

function getStoreFilePath(namespaceHash) {
  if (!/^[a-f0-9]{32}$/.test(namespaceHash)) {
    throw new Error('Invalid namespace key');
  }
  const resolved = path.resolve(INDEX_DIR, `${namespaceHash}.json`);
  if (!resolved.startsWith(INDEX_DIR + path.sep)) {
    throw new Error('Invalid store path');
  }
  return resolved;
}

function loadStore(namespaceHash) {
  const existing = namespaceStores.get(namespaceHash);
  if (existing) return existing;

  const emptyStore = {
    docs: new Map(),
    chunks: []
  };

  try {
    const filePath = getStoreFilePath(namespaceHash);
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (Array.isArray(parsed?.docs)) {
        for (const d of parsed.docs) {
          if (d?.id) emptyStore.docs.set(d.id, d);
        }
      }
      if (Array.isArray(parsed?.chunks)) {
        emptyStore.chunks = parsed.chunks;
      }
    }
  } catch {
    // Ignore corrupted index cache and start clean
  }

  namespaceStores.set(namespaceHash, emptyStore);
  return emptyStore;
}

function persistStore(namespaceHash, store) {
  try {
    fs.mkdirSync(INDEX_DIR, { recursive: true });
    const filePath = getStoreFilePath(namespaceHash);
    const payload = {
      docs: Array.from(store.docs.values()),
      chunks: store.chunks
    };
    fs.writeFileSync(filePath, JSON.stringify(payload), 'utf-8');
  } catch (err) {
    console.warn('[RAG] Failed to persist vector store:', err instanceof Error ? err.message : err);
  }
}

export function chunkText(text, size = 800, overlap = 100) {
  const normalized = typeof text === 'string' ? text.replace(/\r\n/g, '\n') : '';
  const step = Math.max(1, size - overlap);
  const chunks = [];
  for (let i = 0; i < normalized.length; i += step) {
    const slice = normalized.slice(i, i + size);
    if (slice.trim()) {
      chunks.push(slice.trim());
    }
  }
  return chunks;
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function extractBearerToken(req) {
  const authHeader = req.headers['authorization'] || req.headers['Authorization'];
  if (typeof authHeader !== 'string') return '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function extractSessionHeader(req) {
  const raw = req.headers['x-rag-session'];
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return SESSION_KEY_REGEX.test(trimmed) ? trimmed : '';
}

export async function verifyGoogleAccessToken(accessToken) {
  if (!accessToken) {
    const err = new Error('Google Drive authorization required. Please sign in with Google Drive access.');
    err.statusCode = 401;
    throw err;
  }

  const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });

  if (!res.ok) {
    const err = new Error('Google Drive access token is invalid or expired. Please reconnect Google Drive.');
    err.statusCode = 401;
    throw err;
  }

  const info = await res.json();
  if (!info?.sub) {
    const err = new Error('Unable to verify Google account identity.');
    err.statusCode = 401;
    throw err;
  }

  return {
    sub: String(info.sub),
    email: typeof info.email === 'string' ? info.email : '',
    namespaceHash: hashNamespace(`google:${info.sub}`)
  };
}

export async function resolveRagNamespace(req, { requireDriveToken = false } = {}) {
  const bearer = extractBearerToken(req);
  if (bearer) {
    const identity = await verifyGoogleAccessToken(bearer);
    return {
      accessToken: bearer,
      namespaceHash: identity.namespaceHash,
      email: identity.email,
      authMode: 'google'
    };
  }

  if (requireDriveToken) {
    const err = new Error('Google Drive authorization required. Please sign in with Google Drive access.');
    err.statusCode = 401;
    throw err;
  }

  const sessionKey = extractSessionHeader(req);
  if (sessionKey) {
    return {
      accessToken: '',
      namespaceHash: hashNamespace(`session:${sessionKey}`),
      email: '',
      authMode: 'session'
    };
  }

  const err = new Error('Missing authorization or session header.');
  err.statusCode = 401;
  throw err;
}

function escapeDriveQueryValue(val) {
  return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function listDriveFolders(accessToken, searchQuery = '') {
  const clauses = [
    "mimeType='application/vnd.google-apps.folder'",
    'trashed=false'
  ];
  const trimmed = String(searchQuery || '').trim();
  if (trimmed) {
    clauses.push(`name contains '${escapeDriveQueryValue(trimmed.slice(0, 120))}'`);
  }

  const params = new URLSearchParams({
    q: clauses.join(' and '),
    fields: 'files(id,name,modifiedTime)',
    orderBy: 'modifiedTime desc',
    pageSize: '50',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true'
  });

  const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    const err = new Error(
      res.status === 401 || res.status === 403
        ? 'Google Drive access was denied or expired. Reconnect Google Drive and try again.'
        : `Google Drive API error (${res.status}): ${errBody.slice(0, 200)}`
    );
    err.statusCode = res.status === 401 ? 401 : 502;
    throw err;
  }

  const data = await res.json();
  return Array.isArray(data?.files) ? data.files : [];
}

export async function listDriveDocs(accessToken, { folderId = '', query = '' } = {}) {
  const clauses = [
    "mimeType='application/vnd.google-apps.document'",
    'trashed=false'
  ];

  const trimmedFolder = String(folderId || '').trim();
  if (trimmedFolder) {
    if (!DRIVE_ID_REGEX.test(trimmedFolder)) {
      const err = new Error('Invalid Google Drive folder ID format.');
      err.statusCode = 400;
      throw err;
    }
    clauses.push(`'${trimmedFolder}' in parents`);
  }

  const trimmedQuery = String(query || '').trim();
  if (trimmedQuery) {
    clauses.push(`name contains '${escapeDriveQueryValue(trimmedQuery.slice(0, 120))}'`);
  }

  const params = new URLSearchParams({
    q: clauses.join(' and '),
    fields: 'files(id,name,modifiedTime,webViewLink)',
    orderBy: 'modifiedTime desc',
    pageSize: '50',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true'
  });

  const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    const err = new Error(
      res.status === 401 || res.status === 403
        ? 'Google Drive access was denied or expired. Reconnect Google Drive and try again.'
        : `Google Drive API error (${res.status}): ${errBody.slice(0, 200)}`
    );
    err.statusCode = res.status === 401 ? 401 : 502;
    throw err;
  }

  const data = await res.json();
  return Array.isArray(data?.files) ? data.files : [];
}

async function fetchDriveFileMetadata(accessToken, fileId) {
  if (!DRIVE_ID_REGEX.test(fileId)) {
    const err = new Error('Invalid Google Drive file ID.');
    err.statusCode = 400;
    throw err;
  }
  const params = new URLSearchParams({
    fields: 'id,name,mimeType,modifiedTime,webViewLink',
    supportsAllDrives: 'true'
  });
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) {
    const err = new Error(`Failed to fetch Drive file metadata (${res.status})`);
    err.statusCode = res.status === 401 ? 401 : 502;
    throw err;
  }
  return res.json();
}

async function exportDriveDocAsPlainText(accessToken, fileId) {
  if (!DRIVE_ID_REGEX.test(fileId)) {
    const err = new Error('Invalid Google Drive file ID.');
    err.statusCode = 400;
    throw err;
  }
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=text/plain`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) {
    const err = new Error(`Failed to export Google Doc ${fileId} (${res.status})`);
    err.statusCode = res.status === 401 ? 401 : 502;
    throw err;
  }
  return res.text();
}

function parseGeminiError(err) {
  const raw = err instanceof Error ? err.message : String(err);
  let statusCode = err?.status || err?.statusCode || 502;
  let cleanMessage = raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.error?.code) statusCode = Number(parsed.error.code) || statusCode;
    if (parsed?.error?.message) cleanMessage = String(parsed.error.message);
  } catch {
    // not JSON
  }
  const normalized = new Error(cleanMessage);
  normalized.statusCode = statusCode >= 400 && statusCode < 600 ? statusCode : 502;
  return normalized;
}

async function withGeminiRetry(operation, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (err) {
      const normalized = parseGeminiError(err);
      lastError = normalized;
      const isTransient =
        normalized.statusCode === 503 ||
        /high demand|unavailable|temporarily/i.test(normalized.message);
      if (!isTransient || attempt === maxAttempts) {
        throw normalized;
      }
      const delayMs = attempt === 1 ? 650 : 1500;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

export async function embedText(ai, text) {
  const result = await withGeminiRetry(() =>
    ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text,
      config: {
        outputDimensionality: EMBEDDING_DIMENSIONS
      }
    })
  );
  const values = result?.embeddings?.[0]?.values;
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('Embedding response did not include vector values.');
  }
  return values;
}

// 1. Indexing: replace old chunks for this doc, then insert new ones into Supabase pgvector
export async function saveDocChunks(namespaceHash, docId, sourceName, chunksWithEmbeddings) {
  const supabase = getSupabase();
  const { error: deleteError } = await supabase
    .from('rag_chunks')
    .delete()
    .match({ namespace_hash: namespaceHash, doc_id: docId });
  if (deleteError) {
    throw wrapSupabaseError(deleteError, 'Failed to replace existing document chunks.');
  }

  if (!Array.isArray(chunksWithEmbeddings) || chunksWithEmbeddings.length === 0) {
    return;
  }

  const rows = chunksWithEmbeddings.map((c, idx) => ({
    namespace_hash: namespaceHash,
    doc_id: docId,
    source_name: sourceName,
    chunk_index: idx,
    content: c.content,
    embedding: c.embedding
  }));

  const { error: insertError } = await supabase.from('rag_chunks').insert(rows);
  if (insertError) {
    throw wrapSupabaseError(insertError, 'Failed to store document chunks in Supabase.');
  }
}

// 2. Querying: Supabase pgvector RPC similarity search
export async function searchChunks(namespaceHash, queryEmbedding, matchCount = 3) {
  const { data, error } = await getSupabase().rpc('match_rag_chunks', {
    p_namespace: namespaceHash,
    query_embedding: queryEmbedding,
    match_count: matchCount
  });
  if (error) {
    throw wrapSupabaseError(error, 'Failed to query pgvector similarity search.');
  }
  return Array.isArray(data) ? data : [];
}

// 3. Deleting: remove a single document from the user's namespace
export async function deleteDocChunks(namespaceHash, docId) {
  const { data, error } = await getSupabase()
    .from('rag_chunks')
    .delete()
    .match({ namespace_hash: namespaceHash, doc_id: docId })
    .select('id');
  if (error) {
    throw wrapSupabaseError(error, 'Failed to delete document chunks from Supabase.');
  }
  return Array.isArray(data) && data.length > 0;
}

async function listDocSummariesFromSupabase(namespaceHash) {
  const { data, error } = await getSupabase()
    .from('rag_chunks')
    .select('doc_id, source_name, content, created_at')
    .eq('namespace_hash', namespaceHash);
  if (error) {
    throw wrapSupabaseError(error, 'Failed to load indexed documents from Supabase.');
  }

  const rows = Array.isArray(data) ? data : [];
  const byDoc = new Map();

  for (const row of rows) {
    const docId = String(row?.doc_id || '');
    if (!docId) continue;
    const isDrive = docId.startsWith('drive_');
    const existing = byDoc.get(docId) || {
      id: docId,
      name: String(row?.source_name || 'Untitled Document'),
      sourceType: isDrive ? 'google-drive' : 'uploaded-text',
      webViewLink: isDrive
        ? `https://docs.google.com/document/d/${encodeURIComponent(docId.slice('drive_'.length))}/edit`
        : null,
      chunkCount: 0,
      charCount: 0,
      indexedAt: row?.created_at || new Date().toISOString()
    };
    existing.chunkCount += 1;
    existing.charCount += typeof row?.content === 'string' ? row.content.length : 0;
    if (row?.created_at && String(row.created_at) > String(existing.indexedAt)) {
      existing.indexedAt = row.created_at;
    }
    byDoc.set(docId, existing);
  }

  const documents = Array.from(byDoc.values()).sort((a, b) =>
    String(b.indexedAt || '').localeCompare(String(a.indexedAt || ''))
  );

  return {
    documents,
    totalDocs: documents.length,
    totalChunks: rows.length
  };
}

async function indexDocument(ai, namespaceHash, localStore, docMeta, rawText) {
  const chunks = chunkText(rawText, 800, 100);
  if (chunks.length === 0) {
    return { docId: docMeta.id, name: docMeta.name, chunkCount: 0 };
  }

  const boundedChunks = chunks.slice(0, 120);
  const embeddedChunks = [];

  for (let idx = 0; idx < boundedChunks.length; idx++) {
    const content = boundedChunks[idx];
    const embedding = await embedText(ai, content);
    embeddedChunks.push({ content, embedding });
  }

  if (isSupabaseConfigured()) {
    await saveDocChunks(namespaceHash, docMeta.id, docMeta.name, embeddedChunks);
  } else {
    localStore.chunks = localStore.chunks.filter((c) => c.docId !== docMeta.id);
    for (let idx = 0; idx < embeddedChunks.length; idx++) {
      localStore.chunks.push({
        id: `${docMeta.id}#${idx}`,
        docId: docMeta.id,
        sourceName: docMeta.name,
        chunkIndex: idx,
        content: embeddedChunks[idx].content,
        embedding: embeddedChunks[idx].embedding
      });
    }
    localStore.docs.set(docMeta.id, {
      id: docMeta.id,
      name: docMeta.name,
      sourceType: docMeta.sourceType,
      webViewLink: docMeta.webViewLink || null,
      chunkCount: boundedChunks.length,
      charCount: rawText.length,
      indexedAt: new Date().toISOString()
    });
  }

  return {
    docId: docMeta.id,
    name: docMeta.name,
    chunkCount: boundedChunks.length
  };
}

export async function ingestDocuments(req, body) {
  const hasDriveInput =
    Boolean(String(body?.folderId || '').trim()) ||
    (Array.isArray(body?.fileIds) && body.fileIds.length > 0);

  const ctx = await resolveRagNamespace(req, { requireDriveToken: hasDriveInput });
  const ai = getGenAiClient();
  const useSupabase = isSupabaseConfigured();
  const localStore = useSupabase ? null : loadStore(ctx.namespaceHash);
  const indexed = [];

  if (hasDriveInput) {
    let targetFiles = [];
    const folderId = String(body?.folderId || '').trim();
    const fileIds = Array.isArray(body?.fileIds)
      ? body.fileIds.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 25)
      : [];

    if (fileIds.length > 0) {
      for (const fid of fileIds) {
        const meta = await fetchDriveFileMetadata(ctx.accessToken, fid);
        targetFiles.push(meta);
      }
    } else if (folderId) {
      targetFiles = await listDriveDocs(ctx.accessToken, { folderId });
    }

    if (targetFiles.length === 0) {
      const counts = useSupabase
        ? await listDocSummariesFromSupabase(ctx.namespaceHash)
        : { totalDocs: localStore.docs.size, totalChunks: localStore.chunks.length };
      return {
        indexed: [],
        totalDocs: counts.totalDocs,
        totalChunks: counts.totalChunks,
        message: 'No Google Docs found to index.'
      };
    }

    for (const file of targetFiles) {
      const text = await exportDriveDocAsPlainText(ctx.accessToken, file.id);
      const result = await indexDocument(
        ai,
        ctx.namespaceHash,
        localStore,
        {
          id: `drive_${file.id}`,
          name: String(file.name || 'Untitled Google Doc').slice(0, 200),
          sourceType: 'google-drive',
          webViewLink: file.webViewLink || null
        },
        text
      );
      indexed.push(result);
    }
  }

  const rawDocs = Array.isArray(body?.rawDocs) ? body.rawDocs.slice(0, 15) : [];
  for (const item of rawDocs) {
    const title = String(item?.title || '').trim().slice(0, 200);
    const content = String(item?.content || '').slice(0, 200000);
    if (!title || !content.trim()) continue;
    const docId = `local_${crypto.createHash('sha1').update(title).digest('hex').slice(0, 16)}`;
    const result = await indexDocument(
      ai,
      ctx.namespaceHash,
      localStore,
      {
        id: docId,
        name: title,
        sourceType: 'uploaded-text',
        webViewLink: null
      },
      content
    );
    indexed.push(result);
  }

  if (useSupabase) {
    const counts = await listDocSummariesFromSupabase(ctx.namespaceHash);
    return {
      indexed,
      totalDocs: counts.totalDocs,
      totalChunks: counts.totalChunks
    };
  }

  persistStore(ctx.namespaceHash, localStore);
  return {
    indexed,
    totalDocs: localStore.docs.size,
    totalChunks: localStore.chunks.length
  };
}

export async function listIndexedDocuments(req) {
  const ctx = await resolveRagNamespace(req, { requireDriveToken: false });
  if (isSupabaseConfigured()) {
    return listDocSummariesFromSupabase(ctx.namespaceHash);
  }

  const store = loadStore(ctx.namespaceHash);
  const documents = Array.from(store.docs.values()).sort((a, b) =>
    String(b.indexedAt || '').localeCompare(String(a.indexedAt || ''))
  );
  return {
    documents,
    totalDocs: documents.length,
    totalChunks: store.chunks.length
  };
}

export async function deleteIndexedDocument(req, docId) {
  const ctx = await resolveRagNamespace(req, { requireDriveToken: false });
  const decodedId = decodeURIComponent(String(docId || '')).trim();
  if (!decodedId || decodedId.length > 200) {
    const err = new Error('Invalid document ID.');
    err.statusCode = 400;
    throw err;
  }

  if (isSupabaseConfigured()) {
    const deleted = await deleteDocChunks(ctx.namespaceHash, decodedId);
    const counts = await listDocSummariesFromSupabase(ctx.namespaceHash);
    return {
      deleted,
      totalDocs: counts.totalDocs,
      totalChunks: counts.totalChunks
    };
  }

  const store = loadStore(ctx.namespaceHash);
  const existed = store.docs.delete(decodedId);
  store.chunks = store.chunks.filter((c) => c.docId !== decodedId);
  persistStore(ctx.namespaceHash, store);
  return {
    deleted: existed,
    totalDocs: store.docs.size,
    totalChunks: store.chunks.length
  };
}

function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  const sanitized = [];
  for (const turn of history.slice(-20)) {
    const role = turn?.role === 'model' ? 'model' : turn?.role === 'user' ? 'user' : null;
    if (!role) continue;
    const rawParts = Array.isArray(turn?.parts) ? turn.parts : [];
    const textParts = rawParts
      .map((p) => (typeof p?.text === 'string' ? p.text.slice(0, 8000) : ''))
      .filter(Boolean);
    if (textParts.length === 0) continue;
    sanitized.push({
      role,
      parts: textParts.map((text) => ({ text }))
    });
  }
  return sanitized;
}

export async function runRagChat(req, body) {
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (!message) {
    const err = new Error('Message is required.');
    err.statusCode = 400;
    throw err;
  }
  if (message.length > 6000) {
    const err = new Error('Message exceeds maximum length of 6000 characters.');
    err.statusCode = 400;
    throw err;
  }

  const ctx = await resolveRagNamespace(req, { requireDriveToken: false });
  const ai = getGenAiClient();

  const matchCountRaw = Number(body?.matchCount);
  const matchCount = Number.isFinite(matchCountRaw)
    ? Math.max(1, Math.min(6, Math.trunc(matchCountRaw)))
    : 3;

  // 1. Embed the user's question (768-dim to match pgvector column)
  const queryVec = await embedText(ai, message);

  // 2. Vector Search (Supabase pgvector RPC when configured, local cosine fallback otherwise)
  const matches = isSupabaseConfigured()
    ? (await searchChunks(ctx.namespaceHash, queryVec, matchCount)).map((row) => ({
        docId: row.doc_id,
        source_name: row.source_name,
        chunk_index: Number(row.chunk_index ?? 0),
        content: String(row.content ?? ''),
        similarity: Number(row.similarity ?? 0)
      }))
    : (() => {
        const store = loadStore(ctx.namespaceHash);
        const scored = store.chunks.map((chunk) => ({
          id: chunk.id,
          docId: chunk.docId,
          source_name: chunk.sourceName,
          chunk_index: chunk.chunkIndex,
          content: chunk.content,
          similarity: cosineSimilarity(queryVec, chunk.embedding)
        }));
        scored.sort((a, b) => b.similarity - a.similarity);
        return scored.slice(0, matchCount);
      })();

  const knowledgeContext = matches
    .map((m) => `[${m.source_name}]: ${m.content}`)
    .join('\n\n');
  const sources = Array.from(new Set(matches.map((m) => m.source_name)));

  // 3. Score Novelty from closest match (< 0.4 = high emergence)
  const bestSim = matches.length > 0 ? matches[0].similarity : 0.0;
  const noveltyScore = Number((1.0 - bestSim).toFixed(3));

  // 4. Call Gemini with System Rules + Retrieved Context + History
  const history = sanitizeHistory(body?.history);
  const contents = [
    ...history,
    {
      role: 'user',
      parts: [
        {
          text: `Context:\n${knowledgeContext || '(No indexed documents available in Knowledge Context.)'}\n\nQuestion: ${message}`
        }
      ]
    }
  ];

  const personaKey =
    typeof body?.personaId === 'string' &&
    Object.prototype.hasOwnProperty.call(PERSONA_PRESETS, body.personaId)
      ? body.personaId
      : 'default';
  const systemInstruction = PERSONA_PRESETS[personaKey];

  let response;
  try {
    response = await withGeminiRetry(() =>
      ai.models.generateContent({
        model: CHAT_MODEL,
        contents,
        config: {
          systemInstruction
        }
      })
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const shouldFallback =
      err?.statusCode === 503 ||
      err?.statusCode === 429 ||
      /high demand|unavailable|quota exceeded|rate.?limit/i.test(msg);
    if (!shouldFallback) throw err;
    response = await withGeminiRetry(() =>
      ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents,
        config: {
          systemInstruction
        }
      })
    );
  }

  const reply = (response?.text ?? '').trim() || "I don't know.";

  return {
    reply,
    persona_id: personaKey,
    novelty_score: noveltyScore,
    best_similarity: Number(bestSim.toFixed(3)),
    sources,
    matches: matches.map((m) => ({
      source_name: m.source_name,
      chunk_index: m.chunk_index,
      similarity: Number(m.similarity.toFixed(3)),
      snippet: m.content.length > 260 ? `${m.content.slice(0, 260)}…` : m.content
    }))
  };
}
