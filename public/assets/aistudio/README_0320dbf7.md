# Drive RAG + Vector Scoring Starter

## Where each file belongs
- `schema.sql`: Run once in Supabase SQL Editor to create the `documents` vector table.
- `ingest_drive.py`: Offline script—reads Google Docs from `DRIVE_FOLDER_ID`, embeds them, and stores vectors in Supabase.
- `server.py`: Backend API (`POST /api/chat`) + serves `index.html`. Holds secrets and runs vector search + LLM calls.
- `index.html`: Frontend UI—sends `{ message, history }` to `/api/chat` and renders replies, sources, and novelty score.

## Quick Start
1. `pip install -r requirements.txt`
2. Copy `.env.example` to `.env` and fill in your keys + `service_account.json` (shared with your Drive folder).
3. Run `schema.sql` in Supabase.
4. Index your docs: `python ingest_drive.py`
5. Start the server: `uvicorn server:app --reload`
6. Open `http://localhost:8000`
