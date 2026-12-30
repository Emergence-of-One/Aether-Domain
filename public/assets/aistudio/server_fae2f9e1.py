import os
from pathlib import Path
from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.responses import FileResponse
from pydantic import BaseModel
from supabase import create_client
from google import genai

load_dotenv()

app = FastAPI()
supabase = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_KEY"])
ai = genai.Client(api_key=os.environ["GEMINI_API_KEY"])

SYSTEM_INSTRUCTION = (
    "You are an Aetherium assistant. Answer using only the Knowledge Context. "
    "If the answer is not there, say 'I don't know.'"
)


class ChatRequest(BaseModel):
    message: str
    history: list[dict] = []


# Serve the frontend HTML directly so everything runs on http://localhost:8000
@app.get("/")
def serve_frontend():
    return FileResponse(Path(__file__).parent / "index.html")


@app.post("/api/chat")
def chat(req: ChatRequest):
    # 1. Embed the user's question
    query_vec = ai.models.embed_content(
        model="text-embedding-004", contents=req.message
    ).embeddings[0].values

    # 2. Vector Search in Supabase pgvector
    matches = supabase.rpc("match_documents", {
        "query_embedding": query_vec,
        "match_count": 3,
    }).execute().data or []

    knowledge_context = "\n\n".join(f"[{m['source_name']}]: {m['content']}" for m in matches)
    sources = list({m["source_name"] for m in matches})

    # 3. Score Novelty from closest match (< 0.4 = high emergence)
    best_sim = matches[0]["similarity"] if matches else 0.0
    novelty_score = round(1.0 - best_sim, 3)

    # 4. Call Gemini with System Rules + Retrieved Context + History
    contents = req.history + [
        {"role": "user", "parts": [{"text": f"Context:\n{knowledge_context}\n\nQuestion: {req.message}"}]}
    ]
    response = ai.models.generate_content(
        model="gemini-2.5-flash",
        contents=contents,
        config={"system_instruction": SYSTEM_INSTRUCTION, "temperature": 0.2},
    )

    return {"reply": response.text, "novelty_score": novelty_score, "sources": sources}
